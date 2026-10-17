import { ArgoCDToolsPlugin } from '../../src/plugins/ArgoCDToolsPlugin.js';
import { KubernetesToolsPlugin } from '../../src/plugins/KubernetesToolsPlugin.js';
import { KubernetesClient } from '../../src/kubernetes/KubernetesClient.js';
import type { MCPServer } from '../../src/server/MCPServer.js';

jest.mock('../../src/kubernetes/KubernetesClient.js');

describe('Argo CD context fallback', () => {
  it('keeps the requested context when the connection test fails', async () => {
    const previousContext = process.env.MCP_KUBE_CONTEXT;
    const previousPolicy = process.env.MCP_KUBE_CONTEXTS;
    process.env.MCP_KUBE_CONTEXT = 'dev';
    process.env.MCP_KUBE_CONTEXTS = 'prod';
    const reads: string[] = [];
    const ClientMock = KubernetesClient as unknown as jest.Mock;
    ClientMock.mockImplementation((config: { context?: string } = {}) => ({
      resolveContext: (requested?: string) => requested ?? config.context,
      testConnection: async () => false,
      refreshCurrentContext: async () => {},
      customObjects: {
        listNamespacedCustomObject: async () => {
          reads.push(config.context ?? 'dev');
          return { items: [{ metadata: { name: 'prod-app' } }] };
        },
      },
    }));
    const k8s = new KubernetesToolsPlugin();
    const server = {
      getPlugin: () => k8s,
      getLogger: () => ({ info: jest.fn(), debug: jest.fn(), error: jest.fn() }),
      registerTool: jest.fn(),
    } as unknown as jest.Mocked<MCPServer>;

    try {
      await new ArgoCDToolsPlugin().initialize(server);
      const handler = server.registerTool.mock.calls[0][1];
      const result = await handler({ operation: 'list', context: 'prod' });

      expect(reads).toEqual(['prod']);
      expect(JSON.parse(result.content[0].text)).toEqual({
        items: [{ metadata: { name: 'prod-app' } }],
      });
    } finally {
      if (previousContext === undefined) delete process.env.MCP_KUBE_CONTEXT;
      else process.env.MCP_KUBE_CONTEXT = previousContext;
      if (previousPolicy === undefined) delete process.env.MCP_KUBE_CONTEXTS;
      else process.env.MCP_KUBE_CONTEXTS = previousPolicy;
    }
  });
});
