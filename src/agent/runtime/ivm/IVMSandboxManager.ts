import { promises as fs, constants } from 'fs';
import path from 'path';
import type { ToolBridge } from '../../bridge/MCPBridge.js';
import {
  getToolNamespace,
  formatToolAccessor,
  toCamelCase,
} from '../../../utils/toolNamespaces.js';
import { CodeExecutor } from '../code-executor/CodeExecutor.js';
import { IsolatedRuntime } from '../IsolatedRuntime.js';
import { TOOLS_BOOTSTRAP, CONSOLE_BOOTSTRAP } from '../ToolsBootstrap.js';
import type { SandboxOptions, SandboxRuntime } from '../types.js';

export class IVMSandboxManager implements SandboxRuntime {
  private runtime?: IsolatedRuntime;

  constructor(
    private readonly bridge: ToolBridge,
    private readonly options: SandboxOptions,
  ) {}

  async initialize(): Promise<void> {
    if (this.runtime) return;
    const runtime = await IsolatedRuntime.create(
      this.options.memoryLimitMb,
      this.options.timeoutMs,
    );
    this.runtime = runtime;
    try {
      await fs.mkdir(this.options.workspaceDir, { recursive: true });
      const root = await fs.realpath(this.options.workspaceDir);
      await runtime.setData(
        '__toolEntries',
        this.bridge.getRegisteredTools().map((tool) => ({
          server: tool.server,
          name: tool.toolName,
          qualifiedName: tool.qualifiedName,
          description: tool.tool.description,
          camelName: toCamelCase(tool.toolName),
          ...getToolNamespace(tool.toolName),
          accessor: formatToolAccessor(tool.toolName),
          acceptsContext: Boolean((tool.tool.inputSchema as any)?.properties?.context),
          parameters: this.buildParameterDocs(tool.tool.inputSchema),
        })),
      );
      await runtime.setData('__disabledTools', []);
      await runtime.bind('__callMCPTool', (name, args) => this.bridge.callTool(name, args));
      await runtime.bind(
        '__writeConsole',
        (level, message) => {
          if (this.options.logger) {
            const log = level === 'log' ? 'debug' : level;
            this.options.logger.log(log, message);
          } else process.stderr.write(message + '\n');
        },
        false,
      );
      await runtime.bind('__workspaceOperation', async (method, target = '.', data = '') => {
        if (typeof target !== 'string' || typeof data !== 'string')
          throw new Error('Invalid workspace arguments');
        const candidate = path.resolve(root, target);
        const inside = (file: string) => file === root || file.startsWith(root + path.sep);
        if (!inside(candidate)) throw new Error('Workspace access outside of root is not allowed');
        let resolved: string;
        try {
          resolved = await fs.realpath(candidate);
        } catch (error: any) {
          if (method !== 'writeFile' || error.code !== 'ENOENT') throw error;
          const entry = await fs.lstat(candidate).catch(() => undefined);
          if (entry?.isSymbolicLink())
            throw new Error('Workspace access outside of root is not allowed');
          resolved = path.join(
            await fs.realpath(path.dirname(candidate)),
            path.basename(candidate),
          );
        }
        if (!inside(resolved)) throw new Error('Workspace access outside of root is not allowed');
        switch (method) {
          case 'readFile':
            return fs.readFile(resolved, 'utf8');
          case 'writeFile': {
            const file = await fs.open(
              resolved,
              constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
            );
            try {
              await file.writeFile(data, 'utf8');
            } finally {
              await file.close();
            }
            return undefined;
          }
          case 'listDir':
            return fs.readdir(resolved);
          case 'exists':
            return true;
          default:
            throw new Error('Unsupported workspace fs method');
        }
      });
      await runtime.context.eval(
        CONSOLE_BOOTSTRAP +
          TOOLS_BOOTSTRAP +
          `
        (() => {
          const operation = globalThis.__workspaceOperation;
          delete globalThis.__workspaceOperation;
          globalThis.fs = {
            readFile: path => operation('readFile', path),
            writeFile: (path, data) => operation('writeFile', path, data),
            listDir: path => operation('listDir', path),
            exists: path => operation('exists', path).catch(() => false),
          };
          globalThis.__workspaceFs = globalThis.fs;
        })();
      `,
        { timeout: runtime.timeoutMs },
      );
    } catch (error) {
      await this.dispose();
      throw error;
    }
  }

  async run(entryFile: string): Promise<void> {
    await this.initialize();
    const runtime = this.runtime!;
    const executor = new CodeExecutor(runtime.isolate, runtime.context, this.options);
    try {
      await runtime.run(() => executor.execute(entryFile));
    } finally {
      await this.dispose();
    }
  }

  async dispose(): Promise<void> {
    this.runtime?.dispose();
    this.runtime = undefined;
  }

  private buildParameterDocs(schema: any): Array<{
    name: string;
    type: string;
    required: boolean;
    description?: string;
  }> {
    if (!schema || schema.type !== 'object' || !schema.properties) {
      return [];
    }

    return Object.entries(schema.properties).map(([name, prop]) => ({
      name,
      required: Array.isArray(schema.required) ? schema.required.includes(name) : false,
      description: (prop as any)?.description,
      type: this.schemaTypeFromJson(prop),
    }));
  }

  private schemaTypeFromJson(schema: any): string {
    if (!schema) return 'any';
    if (schema.type === 'array') {
      return `${this.schemaTypeFromJson(schema.items)}[]`;
    }
    if (schema.type === 'object') {
      return 'object';
    }
    if (Array.isArray(schema.enum)) {
      return schema.enum.map((value: string) => `'${value}'`).join(' | ');
    }
    return schema.type ?? 'any';
  }
}
