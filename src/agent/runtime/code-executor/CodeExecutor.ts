import type ivm from 'isolated-vm';
import { promises as fs } from 'fs';
import path from 'path';
import ts from 'typescript';
import type { Logger } from 'winston';

export interface CodeExecutorOptions {
  workspaceDir: string;
  timeoutMs?: number;
  logger?: Logger;
}

interface CompiledModule {
  code: string;
  dependencies: Record<string, string>;
}

/** Resolves files on the host; evaluates all module code and exports inside the isolate. */
export class CodeExecutor {
  constructor(
    private readonly isolate: ivm.Isolate,
    private readonly context: ivm.Context,
    private readonly options: CodeExecutorOptions,
  ) {}

  async execute(entryFile: string): Promise<void> {
    const root = await fs.realpath(this.options.workspaceDir);
    const modules = new Map<string, CompiledModule>();
    const load = async (file: string): Promise<string> => {
      const realPath = await fs.realpath(file);
      if (realPath !== root && !realPath.startsWith(root + path.sep)) {
        throw new Error('Module imports and entry files must remain inside the workspace.');
      }
      if (modules.has(realPath)) return realPath;
      const source = await fs.readFile(realPath, 'utf8');
      const code = realPath.endsWith('.json')
        ? `module.exports = ${JSON.stringify(JSON.parse(source))};`
        : ts.transpileModule(source, {
            compilerOptions: {
              module: ts.ModuleKind.CommonJS,
              target: ts.ScriptTarget.ES2022,
              esModuleInterop: true,
            },
          }).outputText;
      const compiled: CompiledModule = { code, dependencies: Object.create(null) };
      modules.set(realPath, compiled);
      const parsed = ts.createSourceFile(
        realPath,
        code,
        ts.ScriptTarget.ES2022,
        true,
        ts.ScriptKind.JS,
      );
      const specifiers = new Set<string>();
      const visit = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'require' &&
          node.arguments.length === 1 &&
          ts.isStringLiteral(node.arguments[0])
        ) {
          specifiers.add(node.arguments[0].text);
        }
        ts.forEachChild(node, visit);
      };
      visit(parsed);
      for (const specifier of specifiers) {
        if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
          throw new Error(`Only relative workspace imports are supported. Got: ${specifier}`);
        }
        const base = path.resolve(path.dirname(realPath), specifier);
        const candidates = [
          base,
          ...['.ts', '.js', '.mjs', '.cjs', '.json'].map((ext) => base + ext),
          path.join(base, 'index.ts'),
          path.join(base, 'index.js'),
        ];
        let resolved: string | undefined;
        for (const candidate of candidates) {
          try {
            if ((await fs.stat(candidate)).isFile()) {
              resolved = candidate;
              break;
            }
          } catch {
            /* Try the next extension. */
          }
        }
        if (!resolved)
          throw new Error(`Unable to resolve module '${specifier}' from '${realPath}'`);
        compiled.dependencies[specifier] = await load(resolved);
      }
      return realPath;
    };
    const entry = await load(path.resolve(root, entryFile));
    // Factories, require functions, exports, and errors are all guest objects. Native module
    // evaluation in isolated-vm 6 does not await top-level await; async factories do.
    const definitions = [...modules]
      .map(
        ([id, module]) =>
          `[${JSON.stringify(id)}, { dependencies: ${JSON.stringify(module.dependencies)}, execute: async (exports, module, require) => {\n${module.code}\n} }]`,
      )
      .join(',\n');
    const script = await this.isolate.compileScript(`(async () => {
      const modules = new Map([${definitions}]);
      const cache = new Map();
      const loading = new Set();
      const load = async id => {
        if (loading.has(id)) throw new Error('Circular workspace imports are unsupported.');
        if (cache.has(id)) return cache.get(id).exports;
        const definition = modules.get(id);
        const module = { exports: {} };
        cache.set(id, module);
        loading.add(id);
        for (const child of Object.values(definition.dependencies)) await load(child);
        const require = specifier => {
          if (!Object.hasOwn(definition.dependencies, specifier))
            throw new Error('Module was not declared as a relative workspace import.');
          return cache.get(definition.dependencies[specifier]).exports;
        };
        await definition.execute(module.exports, module, require);
        loading.delete(id);
        return module.exports;
      };
      await load(${JSON.stringify(entry)});
    })()`);
    try {
      await script.run(this.context, { timeout: this.options.timeoutMs ?? 5000, promise: true });
    } finally {
      script.release();
    }
  }
}
