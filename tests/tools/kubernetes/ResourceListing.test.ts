import { URL } from 'node:url';
import { KubeListTool } from '../../../src/tools/kubernetes/KubeListTool.js';
import { GetResourceTool } from '../../../src/tools/kubernetes/GetResourceTool.js';
import { MCPServer } from '../../../src/server/MCPServer.js';
import { RunCodeTool } from '../../../src/tools/RunCodeTool.js';
import type { KubernetesClient } from '../../../src/kubernetes/KubernetesClient.js';

const pod = (name: string) => ({
  kind: 'Pod',
  apiVersion: 'v1',
  metadata: {
    name,
    namespace: 'payments',
    managedFields: ['large'],
    annotations: { private: 'large' },
  },
  spec: { containers: [{ name: 'api', env: [{ name: 'TOKEN', value: 'private' }] }] },
  status: { phase: 'Running', containerStatuses: [{ ready: false, restartCount: 3 }] },
});

describe('paged Kubernetes resource discovery', () => {
  let getRaw: jest.Mock;
  let client: KubernetesClient;
  beforeEach(() => {
    getRaw = jest.fn();
    client = {
      config: {},
      getRaw,
      getCurrentNamespace: () => 'payments',
    } as unknown as KubernetesClient;
  });

  it('walks two pages with opaque tokens, selectors and stable list metadata', async () => {
    const token = 'a+/= &?';
    getRaw
      .mockResolvedValueOnce({
        metadata: { continue: token, resourceVersion: '42', remainingItemCount: 1 },
        items: [pod('first')],
      })
      .mockResolvedValueOnce({ metadata: { resourceVersion: '42' }, items: [pod('second')] });
    const tool = new KubeListTool();
    const params = {
      resourceType: 'pod',
      namespace: 'payments',
      labelSelector: 'app=api',
      fieldSelector: 'status.phase=Running',
      view: 'summary',
      limit: 1,
    };
    const first = await tool.execute(params, client);
    const second = await tool.execute({ ...params, continue: first.metadata.continue }, client);
    expect([...first.items, ...second.items].map((p) => p.metadata.name)).toEqual([
      'first',
      'second',
    ]);
    expect(first.metadata).toEqual({
      continue: token,
      hasMore: true,
      returnedCount: 1,
      resourceVersion: '42',
      remainingItemCount: 1,
    });
    expect(second.metadata).toMatchObject({ continue: '', hasMore: false, returnedCount: 1 });
    expect(first.coverage.complete).toBe(false);
    expect(second.coverage.complete).toBe(true);
    const query = new URL(getRaw.mock.calls[1][0], 'https://cluster').searchParams;
    expect(query.get('continue')).toBe(token);
    expect(query.get('labelSelector')).toBe('app=api');
    expect(query.get('fieldSelector')).toBe('status.phase=Running');
    expect(query.get('limit')).toBe('1');
    expect(first.items[0]).toMatchObject({ phase: 'Running', readyContainers: 0, restarts: 3 });
    expect(JSON.stringify(first.items)).not.toMatch(/private|managedFields|annotations|spec/);
    expect(first).not.toHaveProperty('total');
  });

  it('defaults summary to bounded API pages and supports all namespaces', async () => {
    getRaw.mockResolvedValue({ metadata: {}, items: [] });
    await new KubeListTool().execute({ resourceType: 'deployment', view: 'summary' }, client);
    expect(getRaw).toHaveBeenCalledWith('/apis/apps/v1/deployments?limit=100');
  });

  it('retains full objects in opt-in full pages', async () => {
    getRaw.mockResolvedValue({ items: [pod('api')] });
    const result = await new KubeListTool().execute({ resourceType: 'pod', limit: 5 }, client);
    expect(result.items[0].spec).toBeDefined();
    expect(result.view).toBe('full');
  });

  it.each(['kube_list', 'kube_get'])('sanitizes full ConfigMap pages in %s', async (name) => {
    const configMap = {
      metadata: { name: 'config', namespace: 'payments' },
      data: { password: 'private-password', greeting: 'hello' },
      binaryData: { token: Buffer.from('private-token').toString('base64') },
    };
    getRaw.mockImplementation(async (path: string) =>
      path === '/api/v1'
        ? { resources: [{ name: 'configmaps', kind: 'ConfigMap', namespaced: true }] }
        : { items: [configMap] },
    );
    const tool = name === 'kube_list' ? new KubeListTool() : new GetResourceTool();
    const result = await tool.execute(
      { resourceType: 'configmap', namespace: 'payments', limit: 1 },
      client,
    );
    expect(result.items[0].data).toEqual({ password: '*** FILTERED ***', greeting: 'hello' });
    expect(Buffer.from(result.items[0].binaryData.token, 'base64').toString()).toBe(
      '*** FILTERED ***',
    );
    expect(configMap.data.password).toBe('private-password');
  });

  it('honors ConfigMap skipSanitize unless global masking is enabled', async () => {
    const previous = process.env.MCP_HIDE_SENSITIVE;
    getRaw.mockImplementation(async (path: string) =>
      path === '/api/v1'
        ? { resources: [{ name: 'configmaps', kind: 'ConfigMap', namespaced: true }] }
        : { items: [{ metadata: { name: 'config' }, data: { password: 'private-password' } }] },
    );
    const params = { resourceType: 'configmap', view: 'full', skipSanitize: true };
    try {
      process.env.MCP_HIDE_SENSITIVE = 'false';
      const unmasked = await new GetResourceTool().execute(params, client);
      expect(unmasked.items[0].data.password).toBe('private-password');
      process.env.MCP_HIDE_SENSITIVE = 'true';
      const masked = await new GetResourceTool().execute(params, client);
      expect(masked.items[0].data.password).toBe('*** FILTERED ***');
    } finally {
      if (previous === undefined) delete process.env.MCP_HIDE_SENSITIVE;
      else process.env.MCP_HIDE_SENSITIVE = previous;
    }
  });

  it('sanitizes a ConfigMap containing only binaryData', async () => {
    const binaryData = { password: Buffer.from('private-password').toString('base64') };
    getRaw.mockResolvedValue({ items: [{ metadata: { name: 'config' }, binaryData }] });
    const result = await new KubeListTool().execute(
      { resourceType: 'configmap', limit: 1 },
      client,
    );
    expect(Buffer.from(result.items[0].binaryData.password, 'base64').toString()).toBe(
      '*** FILTERED ***',
    );
    expect(binaryData.password).toBe(Buffer.from('private-password').toString('base64'));
  });

  it('never returns Secret data in either paged view', async () => {
    getRaw.mockResolvedValue({
      items: [
        {
          kind: 'Secret',
          metadata: { name: 'config' },
          data: { password: 'private-value' },
          stringData: { token: 'private-token' },
        },
      ],
    });
    for (const view of ['summary', 'full']) {
      const result = await new KubeListTool().execute({ resourceType: 'secret', view }, client);
      expect(result.items[0].dataKeys).toEqual(['password', 'token']);
      expect(JSON.stringify(result)).not.toContain('private-');
    }
  });

  it('reads CRD pages through kube_get and retains the current namespace default', async () => {
    getRaw.mockImplementation(async (path: string) => {
      if (path === '/apis')
        return { groups: [{ name: 'example.com', preferredVersion: { version: 'v1' } }] };
      if (path === '/apis/example.com/v1')
        return { resources: [{ name: 'widgets', kind: 'Widget', namespaced: true }] };
      return {
        metadata: { continue: 'next' },
        items: [{ kind: 'Widget', metadata: { name: 'one' }, spec: { large: 'payload' } }],
      };
    });
    const result = await new GetResourceTool().execute(
      { resourceType: 'example.com/v1/widgets', view: 'summary', limit: 2 },
      client,
    );
    expect(getRaw).toHaveBeenLastCalledWith(
      '/apis/example.com/v1/namespaces/payments/widgets?limit=2',
    );
    expect(result.metadata.continue).toBe('next');
    expect(result.items[0]).not.toHaveProperty('spec');
  });

  it('supports cluster-scoped pages and empty filtered pages without losing continuation', async () => {
    getRaw.mockResolvedValue({
      metadata: { continue: 'next' },
      items: [{ metadata: { name: 'pv' }, spec: { storageClassName: 'slow' } }],
    });
    const result = await new KubeListTool().execute(
      {
        resourceType: 'persistentvolume',
        namespace: 'ignored',
        view: 'summary',
        storageClass: 'fast',
      },
      client,
    );
    expect(getRaw).toHaveBeenCalledWith('/api/v1/persistentvolumes?limit=100');
    expect(result.items).toEqual([]);
    expect(result.metadata).toMatchObject({ continue: 'next', hasMore: true, returnedCount: 0 });
  });

  it.each([
    { limit: 0 },
    { limit: 1.5 },
    { limit: 1001 },
    { continue: '' },
    { continue: 42 },
    { view: 'yaml' },
  ])('rejects invalid paging arguments before making requests', async (params) => {
    await expect(
      new KubeListTool().execute({ resourceType: 'pod', ...params }, client),
    ).rejects.toThrow();
    expect(getRaw).not.toHaveBeenCalled();
  });

  it('does not silently discard enrichment or apply paging to a named resource', async () => {
    await expect(
      new KubeListTool().execute(
        { resourceType: 'pod', view: 'summary', includeEvents: true },
        client,
      ),
    ).rejects.toThrow('enrichment');
    await expect(
      new GetResourceTool().execute({ resourceType: 'pod', name: 'api', limit: 1 }, client),
    ).rejects.toThrow('without a name');
    expect(getRaw).not.toHaveBeenCalled();
  });

  it('surfaces expired continuation tokens instead of returning an empty final page', async () => {
    getRaw.mockRejectedValue(Object.assign(new Error('HTTP 410 Gone'), { statusCode: 410 }));
    await expect(
      new KubeListTool().execute({ resourceType: 'pod', continue: 'expired' }, client),
    ).rejects.toThrow('410');
  });

  it('accepts paging parameters at the MCP validation boundary', async () => {
    const server = new MCPServer({ skipGracefulShutdown: true });
    const tool = new KubeListTool();
    server.registerTool(tool.tool, async (params) => params);
    try {
      await expect(
        server.executeTool('kube_list', {
          resourceType: 'pod',
          view: 'summary',
          limit: 3,
          continue: 'next',
        }),
      ).resolves.toMatchObject({ limit: 3, continue: 'next' });
      await expect(
        server.executeTool('kube_list', { resourceType: 'pod', limit: 0 }),
      ).rejects.toThrow();
    } finally {
      await server.stop();
    }
  });

  it('discovers typed paging arguments and reads consecutive pages inside run_code', async () => {
    getRaw
      .mockResolvedValueOnce({ metadata: { continue: 'next' }, items: [pod('first')] })
      .mockResolvedValueOnce({ metadata: {}, items: [pod('second')] });
    const list = new KubeListTool();
    const runtime = new RunCodeTool(undefined, '/nonexistent-paging-manifest');
    (runtime as any).cachedManifest = [
      {
        server: 'cluster',
        tools: [
          {
            name: 'kube_list',
            qualifiedName: 'cluster__kube_list',
            inputSchema: list.tool.inputSchema,
          },
        ],
      },
    ];
    runtime.setToolExecutor((_name, params) => list.execute(params, client));
    expect(runtime.generateGlobalDts()).toContain("view?: 'full' | 'summary'");
    const result = await runtime.execute({
      code: `
      const scope = { resourceType: 'pod', namespace: 'payments', view: 'summary', limit: 1 };
      const first = await tools.kubernetes.list(scope);
      const second = await tools.kubernetes.list({ ...scope, continue: first.metadata.continue });
      return { names: [...first.items, ...second.items].map(p => p.metadata.name), firstComplete: first.coverage.complete };
    `,
    });
    expect(result).toMatchObject({
      success: true,
      result: { names: ['first', 'second'], firstComplete: false },
    });
  });
});
