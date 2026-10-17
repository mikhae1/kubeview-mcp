import {
  KubeBackedToolsPlugin,
  type KubeBackedTool,
} from '../../src/plugins/KubeBackedToolsPlugin.js';
import { KubernetesToolsPlugin } from '../../src/plugins/KubernetesToolsPlugin.js';
import { KubeContextError, getActiveKubeContext } from '../../src/kubernetes/KubeContexts.js';
import type { MCPServer } from '../../src/server/MCPServer.js';

const seen: Array<{ args: unknown; client: unknown; activeContext?: string }> = [];

const fakeTool: KubeBackedTool = {
  tool: {
    name: 'helm_list',
    inputSchema: { type: 'object', properties: { namespace: { type: 'string' } } },
  } as any,
  async execute(args, client) {
    await Promise.resolve();
    seen.push({ args, client, activeContext: getActiveKubeContext() });
    return { ok: true };
  },
};

class TestPlugin extends KubeBackedToolsPlugin<KubeBackedTool> {
  name = 'test-tools';
  protected createToolInstances(): KubeBackedTool[] {
    return [fakeTool];
  }
}

describe('KubeBackedToolsPlugin', () => {
  let k8sPlugin: KubernetesToolsPlugin;
  let server: jest.Mocked<MCPServer>;
  let plugin: TestPlugin;

  beforeEach(async () => {
    seen.length = 0;
    k8sPlugin = new KubernetesToolsPlugin();
    jest
      .spyOn(k8sPlugin, 'resolveContextName')
      .mockImplementation((requested?: string) =>
        requested === 'staging' ? 'arn:staging' : (requested ?? 'dev'),
      );
    jest
      .spyOn(k8sPlugin, 'createOrReuseClient')
      .mockImplementation(async (context?: string) => ({ context }) as any);
    server = {
      getPlugin: jest.fn(() => k8sPlugin),
      getLogger: jest.fn(() => ({ info: jest.fn(), debug: jest.fn(), error: jest.fn() })),
      registerTool: jest.fn(),
    } as any;
    plugin = new TestPlugin();
    await plugin.initialize(server);
  });

  const handler = () => server.registerTool.mock.calls[0][1];

  it('adds the context argument to registered tools', () => {
    const tool = server.registerTool.mock.calls[0][0];
    expect(Object.keys((tool.inputSchema as any).properties)).toEqual(['namespace', 'context']);
  });

  it('uses the client for the resolved context and exposes it to CLI fallbacks', async () => {
    await handler()({ namespace: 'apps', context: 'staging' });

    expect(k8sPlugin.createOrReuseClient).toHaveBeenCalledWith('arn:staging');
    expect(seen).toEqual([
      {
        args: { namespace: 'apps' },
        client: { context: 'arn:staging' },
        activeContext: 'arn:staging',
      },
    ]);
  });

  it('keeps the resolved context for the CLI fallback when the API client is unavailable', async () => {
    (k8sPlugin.createOrReuseClient as jest.Mock).mockRejectedValue(new Error('forbidden'));

    await handler()({ context: 'staging' });

    expect(seen).toEqual([{ args: {}, client: undefined, activeContext: 'arn:staging' }]);
  });

  it('never falls back to the CLI for a rejected context', async () => {
    (k8sPlugin.resolveContextName as jest.Mock).mockImplementation(() => {
      throw new KubeContextError('not allowed');
    });

    await expect(handler()({ context: 'prod' })).rejects.toThrow('not allowed');
    await expect(handler()({})).rejects.toThrow('not allowed');
    expect(seen).toEqual([]);
  });

  it('keeps the legacy CLI path when kubeconfig cannot be read and no context is requested', async () => {
    (k8sPlugin.resolveContextName as jest.Mock).mockImplementation(() => {
      throw new Error('Kubeconfig file not found');
    });

    await handler()({});
    await expect(handler()({ context: 'staging' })).rejects.toThrow('Kubeconfig file not found');
    expect(seen).toEqual([{ args: {}, client: undefined, activeContext: undefined }]);
  });
});
