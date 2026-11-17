import type ivm from 'isolated-vm';

/** Owns one isolate. Only copied data and closure-private bridges cross its boundary. */
export class IsolatedRuntime {
  private references: ivm.Reference[] = [];
  private closed = false;

  private constructor(
    readonly isolate: ivm.Isolate,
    readonly context: ivm.Context,
    private readonly native: typeof ivm,
    readonly timeoutMs: number,
  ) {}

  static async create(memoryLimitMb = 256, timeoutMs = 5000): Promise<IsolatedRuntime> {
    if (
      !Number.isInteger(memoryLimitMb) ||
      memoryLimitMb < 8 ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs < 1
    ) {
      throw new Error('Sandbox requires memoryLimitMb >= 8 and timeoutMs >= 1 (integers).');
    }
    const noSnapshot =
      process.execArgv.includes('--no-node-snapshot') ||
      /(?:^|\s)--no-node-snapshot(?:\s|$)/.test(process.env.NODE_OPTIONS ?? '');
    if (!noSnapshot) {
      throw new Error(
        'Sandbox isolation requires Node.js with --no-node-snapshot. No unsafe fallback is available.',
      );
    }
    const major = Number(process.versions.node.split('.')[0]);
    if (major !== 24 && major !== 26) {
      throw new Error(
        `Code mode requires Node.js 24 or 26 LTS; received ${process.version}. ` +
          'Use the version in .nvmrc (nvm install && nvm use), then run npm ci. ' +
          'Execution is refused; no unsafe fallback is available.',
      );
    }
    let isolate: ivm.Isolate | undefined;
    try {
      const { default: native } = await import('isolated-vm');
      isolate = new native.Isolate({ memoryLimit: memoryLimitMb });
      const context = await isolate.createContext();
      return new IsolatedRuntime(isolate, context, native, timeoutMs);
    } catch (cause) {
      isolate?.dispose();
      throw new Error(
        `Sandbox isolation unavailable for Node.js ${process.version} (${process.platform}/${process.arch}, ABI ${process.versions.modules}). ` +
          'Run npm rebuild isolated-vm with this Node.js version, or reinstall with npm ci. ' +
          'Execution is refused; no unsafe fallback is available. ' +
          `Native error: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
  }

  async setData(name: string, value: unknown): Promise<void> {
    await this.context.global.set(name, value, { copy: true });
  }

  /** The reference is a closure argument, never a property of the guest global. */
  async bind(name: string, callback: (...args: any[]) => unknown, async = true): Promise<void> {
    const invoke = (...args: unknown[]) => {
      if (this.closed) throw new Error('Sandbox execution has ended.');
      return callback(...args);
    };
    // Resolve host rejections into copied envelopes; create guest errors in the isolate.
    const failure = (error: unknown) => ({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
    const reference = new this.native.Reference(
      async
        ? async (...args: unknown[]) => {
            try {
              return { ok: true, value: await invoke(...args) };
            } catch (error) {
              return failure(error);
            }
          }
        : (...args: unknown[]) => {
            try {
              return { ok: true, value: invoke(...args) };
            } catch (error) {
              return failure(error);
            }
          },
    );
    this.references.push(reference);
    await this.context.evalClosure(
      `
      const bridge = $0;
      globalThis[${JSON.stringify(name)}] = ${async ? 'async ' : ''}(...args) => {
      const result = ${async ? 'await ' : ''}bridge.${async ? 'apply' : 'applySync'}(
        undefined, args, { arguments: { copy: true }, result: { copy: true${async ? ', promise: true' : ''} } }
      );
      if (!result.ok) throw new Error(result.error);
      return result.value;
      };
    `,
      [reference],
      { timeout: this.timeoutMs },
    );
  }

  async evaluate(code: string): Promise<unknown> {
    return this.run(() =>
      this.context.eval(code, {
        timeout: this.timeoutMs,
        promise: true,
        copy: true,
      }),
    );
  }

  /** A host timer also covers asynchronous waits and code resumed after await. */
  async run<T>(execute: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        execute(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Sandbox exceeded the ${this.timeoutMs}ms wall-clock timeout`));
            this.dispose();
          }, this.timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      this.dispose();
    }
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.isolate.dispose();
    for (const reference of this.references) reference.release();
    this.references = [];
  }
}
