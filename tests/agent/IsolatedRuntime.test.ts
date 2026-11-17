import { IsolatedRuntime } from '../../src/agent/runtime/IsolatedRuntime.js';

describe('IsolatedRuntime', () => {
  it('fails closed before loading native code when snapshots are enabled', async () => {
    const argv = process.execArgv;
    const nodeOptions = process.env.NODE_OPTIONS;
    process.execArgv = [];
    delete process.env.NODE_OPTIONS;
    try {
      await expect(IsolatedRuntime.create()).rejects.toThrow('--no-node-snapshot');
    } finally {
      process.execArgv = argv;
      if (nodeOptions !== undefined) process.env.NODE_OPTIONS = nodeOptions;
    }
  });

  it.each([
    [0, 100],
    [256, 0],
    [NaN, 100],
    [8, Infinity],
  ])('rejects invalid resource limits (%s, %s)', async (memory, timeout) => {
    await expect(IsolatedRuntime.create(memory, timeout)).rejects.toThrow('integers');
  });

  it('rejects unsupported Node.js before loading a potentially incompatible native addon', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.versions, 'node')!;
    Object.defineProperty(process.versions, 'node', { ...descriptor, value: '25.2.1' });
    try {
      await expect(IsolatedRuntime.create()).rejects.toThrow('Node.js 24 or 26 LTS');
    } finally {
      Object.defineProperty(process.versions, 'node', descriptor);
    }
  });

  it('enforces isolate memory limits and can create a fresh isolate afterward', async () => {
    const runtime = await IsolatedRuntime.create(8, 1000);
    await expect(
      runtime.evaluate(
        `const chunks = []; for (let i = 0; i < 100; i++) chunks.push(new Array(100000).fill(i));`,
      ),
    ).rejects.toThrow(/memory|disposed/i);
    const next = await IsolatedRuntime.create(8, 1000);
    expect(await next.evaluate('42')).toBe(42);
  });

  it('copies host errors into guest errors without host constructors', async () => {
    const runtime = await IsolatedRuntime.create();
    await runtime.bind('fail', async () => {
      throw new Error('denied');
    });
    expect(
      await runtime.evaluate(`(async () => {
      try { await fail(); } catch (error) {
        return { message: error.message, process: error.constructor.constructor('return typeof process')() };
      }
    })()`),
    ).toEqual({ message: 'denied', process: 'undefined' });
  });
});
