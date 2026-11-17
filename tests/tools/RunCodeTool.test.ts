import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import os from 'os';
import { RunCodeTool } from '../../src/tools/RunCodeTool.js';
import { disabledToolDetails } from '../../src/utils/ToolPolicy.js';

describe('RunCodeTool', () => {
  it('keeps host capabilities outside the isolate, including function constructors', async () => {
    const tool = new RunCodeTool(undefined, '/nonexistent');
    const response = await tool.execute({
      code: `return {
      process: typeof process, require: typeof require, Buffer: typeof Buffer,
      fetch: typeof fetch, fs: typeof fs,
      consoleConstructor: console.log.constructor('return typeof process')(),
      toolConstructor: tools.call.constructor('return typeof process')(),
      asyncConstructor: await tools.call.constructor('return typeof require')(),
      bridge: typeof __callMCPToolBridge,
      ivm: typeof ivm,
    };`,
    });
    expect(response).toMatchObject({
      success: true,
      result: {
        process: 'undefined',
        require: 'undefined',
        Buffer: 'undefined',
        fetch: 'undefined',
        fs: 'undefined',
        consoleConstructor: 'undefined',
        toolConstructor: 'undefined',
        asyncConstructor: 'undefined',
        bridge: 'undefined',
        ivm: 'undefined',
      },
    });
  });

  it('copies tool results and arguments without sharing host prototypes or state', async () => {
    const tool = new RunCodeTool(undefined, '/nonexistent');
    const hostResult = { nested: { value: 1 } };
    let received: any;
    tool.setToolExecutor(async (_name, args) => {
      received = args;
      return hostResult;
    });
    expect(
      await tool.execute({
        code: `
      const args = { nested: { value: 1 } };
      const result = await tools.call('test', args);
      args.nested.value = 2;
      result.nested.value = 3;
      return result.constructor.constructor('return typeof process')();
    `,
      }),
    ).toMatchObject({ success: true, result: 'undefined' });
    expect(hostResult.nested.value).toBe(1);
    expect(received.nested.value).toBe(1);
  });

  it('stops CPU work resumed after await and permits subsequent executions', async () => {
    const tool = new RunCodeTool({ memoryLimitMb: 32, timeoutMs: 100 }, '/nonexistent');
    tool.setToolExecutor(async () => ({ ok: true }));
    const response = await tool.execute({ code: `await tools.call('test'); while (true) {}` });
    expect(response.success).toBe(false);
    expect(await tool.execute({ code: 'return 42;' })).toMatchObject({ success: true, result: 42 });
  });

  it('does not continue tool calls after its asynchronous deadline', async () => {
    const tool = new RunCodeTool({ memoryLimitMb: 32, timeoutMs: 100 }, '/nonexistent');
    let finish!: (value: unknown) => void;
    const executor = jest.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    tool.setToolExecutor(executor);
    const response = await tool.execute({
      code: `await tools.call('first'); await tools.call('second');`,
    });
    expect(response.success).toBe(false);
    finish({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(executor).toHaveBeenCalledTimes(1);
  });

  it('starts each execution with fresh globals and metadata', async () => {
    const tool = new RunCodeTool(undefined, '/nonexistent');
    await tool.execute({ code: 'globalThis.persisted = true; tools.list = () => [1];' });
    expect(
      await tool.execute({ code: 'return { leaked: typeof persisted, tools: tools.list() };' }),
    ).toMatchObject({ success: true, result: { leaked: 'undefined', tools: [] } });
  });

  it('copies tool results and metadata instead of exposing host objects', async () => {
    const tool = new RunCodeTool(undefined, '/nonexistent');
    const hostResult = { nested: { value: 'original' } };
    const schema = { type: 'object' as const, properties: {} };
    tool.setToolExecutor(async () => hostResult);
    tool.setTools([{ name: 'kube_get', inputSchema: schema }]);
    const response = await tool.execute({
      code: `
      const result = await tools.kubernetes.get({});
      result.nested.value = 'guest';
      tools.list()[0].inputSchema.type = 'guest';
      return result.constructor.constructor('return typeof process')();
    `,
    });
    expect(response).toMatchObject({ success: true, result: 'undefined' });
    expect(hostResult.nested.value).toBe('original');
    expect(schema.type).toBe('object');
  });

  it('executes code and returns values', async () => {
    const tool = new RunCodeTool(undefined, '/path/does/not/exist');
    const response = await tool.execute({
      code: `
        console.log({ status: 'ok' });
        return { hello: 'code-mode' };
      `,
    });

    const payload = response as any;
    expect(payload.success).toBe(true);
    expect(payload.result).toEqual({ hello: 'code-mode' });
    // stdout is only included when success is false or result is empty (per implementation)
    expect(payload.stdout).toBeUndefined();
  });

  it('reports errors when code fails', async () => {
    const tool = new RunCodeTool(undefined, '/path/does/not/exist');
    const response = await tool.execute({
      code: 'throw new Error("test error")',
    });

    const payload = response as any;
    expect(payload.success).toBe(false);
    expect(payload.error.message).toContain('test error');
  });

  it('enforces a wall-clock timeout around asynchronous tool calls', async () => {
    const tool = new RunCodeTool({ memoryLimitMb: 256, timeoutMs: 20 }, '/path/does/not/exist');
    tool.setToolExecutor(() => new Promise(() => undefined));
    const response = await tool.execute({ code: `return tools.call('never', {});` });
    expect((response as any).success).toBe(false);
    expect((response as any).error.message).toContain('wall-clock timeout');
  });

  it('bounds captured console output', async () => {
    const tool = new RunCodeTool(undefined, '/path/does/not/exist');
    const response = await tool.execute({ code: `console.log('x'.repeat(70000));` });
    expect((response as any).stdout.length).toBeLessThan(66_000);
    expect((response as any).stdout).toContain('[output truncated]');
  });

  it('generates tool helpers from manifest', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'run-code-tool-'));
    const manifestPath = path.join(tmpDir, 'manifest.json');
    writeFileSync(
      manifestPath,
      JSON.stringify(
        [
          {
            server: 'demo-server',
            tools: [
              {
                name: 'foo_bar',
                qualifiedName: 'demo-server__foo_bar',
                description: 'Foo does things',
              },
            ],
          },
        ],
        null,
        2,
      ),
    );

    const tool = new RunCodeTool(undefined, manifestPath);
    expect(tool.tool.description).toContain('progressively discovered');

    // Check that the helper function exists in generated code
    const response = await tool.execute({ code: 'return typeof tools.other.fooBar;' });
    expect((response as any).result).toBe('function');

    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('keeps detailed API documentation outside the compact description', async () => {
    const tool = new RunCodeTool(undefined, '/path/does/not/exist');
    expect(tool.tool.description).toContain('file:///sys/global.d.ts');
    expect(tool.tool.description).not.toContain('API Reference');
  });

  it('points to progressive discovery in the description', async () => {
    const tool = new RunCodeTool(undefined, '/path/does/not/exist');
    expect(tool.tool.description).toContain('tools.search');
  });

  it('can call tools when executor is set', async () => {
    const tool = new RunCodeTool(undefined, '/path/does/not/exist');

    // Mock tool executor - returns standard Kubernetes format
    const mockExecutor = jest.fn().mockResolvedValue({ items: ['pod1', 'pod2'] });
    tool.setToolExecutor(mockExecutor);

    const response = await tool.execute({
      code: `
        const result = await tools.call('test__tool', { arg: 'value' });
        return result;
      `,
    });

    const payload = response as any;
    expect(payload.success).toBe(true);
    // unwrapResult preserves { items: [...] } format when items already exists
    expect(payload.result).toEqual({ items: ['pod1', 'pod2'] });
    expect(mockExecutor).toHaveBeenCalledWith('test__tool', { arg: 'value' });
  });

  it('hides and executor-denies approval-gated tools inside run_code', async () => {
    const tool = new RunCodeTool(undefined, '/path/does/not/exist');
    const mockExecutor = jest.fn().mockResolvedValue({ ok: true });
    tool.setDeniedTools(['kube_pod_exec', 'kube_port_forward']);
    tool.setToolExecutor(mockExecutor);
    tool.setTools([
      { name: 'kube_list', inputSchema: { type: 'object' } },
      { name: 'kube_pod_exec', inputSchema: { type: 'object' } },
      { name: 'kube_port_forward', inputSchema: { type: 'object' } },
    ]);

    const discovery = await tool.execute({
      code: `return {
        listed: tools.list(),
        execSearch: tools.search('kube_pod_exec'),
        portHelp: tools.help('kube_port_forward'),
        execHelper: typeof tools.kubernetes.podExec,
        portHelper: typeof tools.kubernetes.portForward,
      };`,
    });
    expect((discovery as any).result).toMatchObject({
      execSearch: [],
      portHelp: null,
      execHelper: 'undefined',
      portHelper: 'undefined',
    });
    expect(JSON.stringify((discovery as any).result.listed)).not.toContain('kube_pod_exec');
    expect(JSON.stringify((discovery as any).result.listed)).not.toContain('kube_port_forward');

    const bypass = await tool.execute({
      code: `return tools.call('cluster__kube_pod_exec', { podName: 'api-0', command: 'id' });`,
    });
    expect((bypass as any).success).toBe(false);
    expect((bypass as any).error.message).toContain('guarded top-level');
    expect(mockExecutor).not.toHaveBeenCalled();
  });

  it('defaults the context for context-aware tools from run_code and tools.withContext()', async () => {
    const tool = new RunCodeTool(undefined, '/path/does/not/exist');
    const executor = jest.fn().mockResolvedValue({ items: [] });
    tool.setToolExecutor(executor);
    const contextSchema = {
      type: 'object' as const,
      properties: { namespace: { type: 'string' }, context: { type: 'string' } },
    };
    tool.setTools([
      { name: 'kube_list', inputSchema: contextSchema },
      { name: 'kube_contexts', inputSchema: { type: 'object', properties: {} } },
    ]);

    const response = await tool.execute({
      context: 'staging',
      code: `
        await tools.kubernetes.list({ namespace: 'api' });
        await tools.kubernetes.list({ namespace: 'api', context: 'prod' });
        await tools.withContext('dev').kubernetes.list({});
        await tools.withContext('dev').call('kube_list', {});
        await tools.kubernetes.contexts({});
        return 'ok';
      `,
    });

    expect((response as any).success).toBe(true);
    expect(executor.mock.calls).toEqual([
      ['kube_list', { namespace: 'api', context: 'staging' }],
      ['kube_list', { namespace: 'api', context: 'prod' }],
      ['kube_list', { context: 'dev' }],
      ['kube_list', { context: 'dev' }],
      ['kube_contexts', {}],
    ]);
    expect(tool.generateGlobalDts()).toContain('withContext(context: string): ToolsApi');
  });

  it('reports permanent and configurable denials through tools.disabled()', async () => {
    const tool = new RunCodeTool(undefined, '/path/does/not/exist');
    tool.setDisabledToolDetails(disabledToolDetails(['kube_port_forward']));
    const response = await tool.execute({ code: 'return tools.disabled();' });
    expect((response as any).result).toEqual([
      expect.objectContaining({ name: 'kube_pod_exec', configurable: false }),
      expect.objectContaining({ name: 'kube_port_forward', configurable: true }),
    ]);
    expect(tool.generateGlobalDts()).toContain('disabled(): DisabledToolSummary[]');
  });

  it('allows a configurable capability when it is not denied', async () => {
    const tool = new RunCodeTool(undefined, '/path/does/not/exist');
    const executor = jest.fn().mockResolvedValue({ address: '127.0.0.1:9000' });
    tool.setDeniedTools(['kube_pod_exec']);
    tool.setToolExecutor(executor);
    tool.setTools([
      { name: 'kube_port_forward', inputSchema: { type: 'object' } },
      { name: 'kube_pod_exec', inputSchema: { type: 'object' } },
    ]);
    const response = await tool.execute({
      code: `return tools.kubernetes.portForward({ remotePort: 80 });`,
    });
    expect((response as any).success).toBe(true);
    expect(executor).toHaveBeenCalledWith('kube_port_forward', { remotePort: 80 });
  });

  it('provides tools.search helper for discovery', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'run-code-tool-'));
    const manifestPath = path.join(tmpDir, 'manifest.json');
    writeFileSync(
      manifestPath,
      JSON.stringify([
        {
          server: 'demo-server',
          tools: [
            { name: 'list_pods', qualifiedName: 'demo__list_pods', description: 'List all pods' },
            { name: 'get_logs', qualifiedName: 'demo__get_logs', description: 'Get pod logs' },
          ],
        },
      ]),
    );

    const tool = new RunCodeTool(undefined, manifestPath);
    const response = await tool.execute({
      code: `
        return tools.search('pods');
      `,
    });

    const payload = response as any;
    expect(payload.success).toBe(true);
    const searchResults = payload.result;
    expect(searchResults.some((r: any) => r.name === 'list_pods')).toBe(true);

    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('provides tools.help helper for detailed docs', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'run-code-tool-'));
    const manifestPath = path.join(tmpDir, 'manifest.json');
    writeFileSync(
      manifestPath,
      JSON.stringify([
        {
          server: 'demo-server',
          tools: [
            {
              name: 'list_items',
              qualifiedName: 'demo__list_items',
              description: 'List items in namespace',
              inputSchema: {
                kind: 'object',
                properties: [
                  {
                    name: 'namespace',
                    required: false,
                    schema: { kind: 'string' },
                    description: 'Filter by ns',
                  },
                ],
              },
            },
          ],
        },
      ]),
    );

    const tool = new RunCodeTool(undefined, manifestPath);
    const response = await tool.execute({
      code: `
        return tools.help('listItems');
      `,
    });

    const payload = response as any;
    expect(payload.success).toBe(true);
    const helpData = payload.result;
    expect(helpData.name).toBe('list_items');
    expect(helpData.parameters).toHaveLength(1);
    expect(helpData.parameters[0].name).toBe('namespace');

    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('unwraps { pods: [...] } format to { items: [...] }', async () => {
    const tool = new RunCodeTool(undefined, '/path/does/not/exist');

    // Mock tool executor returning { pods: [...] } format (like kube_list)
    const mockExecutor = jest.fn().mockResolvedValue({
      total: 2,
      namespace: 'default',
      pods: [{ name: 'pod1' }, { name: 'pod2' }],
    });
    tool.setToolExecutor(mockExecutor);

    const response = await tool.execute({
      code: `
        const result = await tools.call('kube_list', { namespace: 'default' });
        return result;
      `,
    });

    const payload = response as any;
    expect(payload.success).toBe(true);
    // unwrapResult should convert { pods: [...] } to { items: [...] }
    expect(payload.result).toEqual({
      items: [{ name: 'pod1' }, { name: 'pod2' }],
    });
  });

  it('wraps arrays returned directly to { items: [...] }', async () => {
    const tool = new RunCodeTool(undefined, '/path/does/not/exist');

    // Mock tool executor returning array directly (like get_replicasets)
    const mockExecutor = jest.fn().mockResolvedValue([
      { name: 'rs1', replicas: 2 },
      { name: 'rs2', replicas: 3 },
    ]);
    tool.setToolExecutor(mockExecutor);

    const response = await tool.execute({
      code: `
        const result = await tools.call('get_replicasets', { namespace: 'default' });
        return result;
      `,
    });

    const payload = response as any;
    expect(payload.success).toBe(true);
    // unwrapResult should wrap array to { items: [...] }
    expect(payload.result).toEqual({
      items: [
        { name: 'rs1', replicas: 2 },
        { name: 'rs2', replicas: 3 },
      ],
    });
  });

  it('preserves { items: [...] } format when already present', async () => {
    const tool = new RunCodeTool(undefined, '/path/does/not/exist');

    // Mock tool executor returning standard Kubernetes format
    const mockExecutor = jest.fn().mockResolvedValue({
      items: [{ name: 'item1' }, { name: 'item2' }],
      metadata: { resourceVersion: '123' },
    });
    tool.setToolExecutor(mockExecutor);

    const response = await tool.execute({
      code: `
        const result = await tools.call('some_tool', {});
        return result;
      `,
    });

    const payload = response as any;
    expect(payload.success).toBe(true);
    // unwrapResult should preserve { items: [...] } format
    expect(payload.result).toEqual({
      items: [{ name: 'item1' }, { name: 'item2' }],
      metadata: { resourceVersion: '123' },
    });
  });
});
