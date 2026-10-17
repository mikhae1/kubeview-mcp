import { KubernetesToolsPlugin } from '../../src/plugins/KubernetesToolsPlugin.js';
import { KubernetesClient } from '../../src/kubernetes/KubernetesClient.js';
import { KubeContextError } from '../../src/kubernetes/KubeContexts.js';
import { MCPServer } from '../../src/server/MCPServer.js';
import winston from 'winston';

// Mock dependencies
jest.mock('../../src/kubernetes/KubernetesClient.js');
jest.mock('winston');

const toolMocks: Record<string, ReturnType<typeof createMockTool>> = {};

// Create mock tool instances
function createMockTool(name: string, extra: Record<string, unknown> = {}) {
  const tool = {
    tool: {
      name,
      description: `Mock ${name}`,
      inputSchema: { type: 'object', properties: {} },
    },
    execute: jest.fn().mockResolvedValue({ result: 'mock result' }),
    ...extra,
  };
  toolMocks[name] = tool;
  return tool;
}

// Mock the tools module (consolidated)
jest.mock('../../src/tools/kubernetes/index.js', () => {
  return {
    KubeDiagnoseTool: jest.fn().mockImplementation(() => createMockTool('kube_diagnose')),
    KubeListTool: jest.fn().mockImplementation(() => createMockTool('kube_list')),
    KubeMetricsTool: jest.fn().mockImplementation(() => createMockTool('kube_metrics')),
    GetResourceTool: jest.fn().mockImplementation(() => createMockTool('kube_get')),
    KubeLogTool: jest.fn().mockImplementation(() => createMockTool('kube_logs')),
    PortForwardTool: jest.fn().mockImplementation(() => createMockTool('kube_port_forward')),
    ExecTool: jest.fn().mockImplementation(() => createMockTool('kube_pod_exec')),
    KubeNetTool: jest.fn().mockImplementation(() => createMockTool('kube_net')),
    KubeContextsTool: jest
      .fn()
      .mockImplementation(() => createMockTool('kube_contexts', { kubeConfigOnly: true })),
  };
});

describe('KubernetesToolsPlugin', () => {
  let plugin: KubernetesToolsPlugin;
  let mockServer: jest.Mocked<MCPServer>;
  let mockLogger: jest.Mocked<winston.Logger>;
  let resolveContext: jest.Mock;
  let testConnection: jest.Mock;
  const ClientMock = KubernetesClient as unknown as jest.Mock;

  function handlerFor(name: string) {
    const call = mockServer.registerTool.mock.calls.find((entry) => entry[0].name === name);
    expect(call).toBeDefined();
    return call![1];
  }

  beforeEach(() => {
    jest.clearAllMocks();

    mockLogger = {
      info: jest.fn(),
      debug: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      level: 'info',
    } as any;

    resolveContext = jest.fn((requested?: string) =>
      requested === 'staging' ? 'arn:staging' : (requested ?? 'dev'),
    );
    testConnection = jest.fn().mockResolvedValue(true);
    ClientMock.mockImplementation((config: { context?: string } = {}) => ({
      config,
      resolveContext,
      testConnection,
      getCurrentContext: jest.fn(() => config.context ?? 'dev'),
    }));

    mockServer = {
      getLogger: jest.fn().mockReturnValue(mockLogger),
      registerTool: jest.fn(),
    } as any;

    plugin = new KubernetesToolsPlugin();
  });

  describe('Plugin Initialization', () => {
    it('registers all tools and adds the context argument to cluster tools', async () => {
      await plugin.initialize(mockServer);

      const tools = mockServer.registerTool.mock.calls.map((call) => call[0]);
      expect(tools.map((tool) => tool.name)).toEqual([
        'kube_list',
        'kube_diagnose',
        'kube_metrics',
        'kube_get',
        'kube_logs',
        'kube_port_forward',
        'kube_pod_exec',
        'kube_net',
        'kube_contexts',
      ]);
      for (const tool of tools) {
        const properties = (tool.inputSchema as any).properties;
        expect(Boolean(properties.context)).toBe(tool.name !== 'kube_contexts');
      }
    });

    it('should handle initialization errors', async () => {
      mockServer.getLogger.mockImplementation(() => {
        throw new Error('Logger initialization failed');
      });

      await expect(plugin.initialize(mockServer)).rejects.toThrow('Logger initialization failed');
    });
  });

  describe('Context selection', () => {
    it('uses a client pinned to the default context when no context is passed', async () => {
      await plugin.initialize(mockServer);
      await handlerFor('kube_list')({ namespace: 'api' });

      expect(resolveContext).toHaveBeenCalledWith(undefined);
      expect(ClientMock).toHaveBeenLastCalledWith(expect.objectContaining({ context: 'dev' }));
      expect(testConnection).toHaveBeenCalledTimes(1);
      expect(toolMocks.kube_list.execute).toHaveBeenCalledWith(
        { namespace: 'api' },
        expect.objectContaining({ config: expect.objectContaining({ context: 'dev' }) }),
      );
    });

    it('resolves the requested context and strips it from tool arguments', async () => {
      await plugin.initialize(mockServer);
      await handlerFor('kube_diagnose')({ name: 'api', context: 'staging' });

      expect(resolveContext).toHaveBeenCalledWith('staging');
      expect(toolMocks.kube_diagnose.execute).toHaveBeenCalledWith(
        { name: 'api' },
        expect.objectContaining({ config: expect.objectContaining({ context: 'arn:staging' }) }),
      );
    });

    it('caches one client per resolved context', async () => {
      const dev = await plugin.createOrReuseClient();
      const devAgain = await plugin.createOrReuseClient('dev');
      const staging = await plugin.createOrReuseClient('staging');

      expect(devAgain).toBe(dev);
      expect(staging).not.toBe(dev);
      expect((staging as any).config.context).toBe('arn:staging');
      expect(testConnection).toHaveBeenCalledTimes(2);
    });

    it('surfaces unknown or disallowed contexts without connecting', async () => {
      resolveContext.mockImplementation(() => {
        throw new KubeContextError("Kubernetes context 'prod' is not allowed");
      });
      await plugin.initialize(mockServer);

      await expect(handlerFor('kube_list')({ context: 'prod' })).rejects.toThrow('not allowed');
      expect(testConnection).not.toHaveBeenCalled();
      expect(toolMocks.kube_list.execute).not.toHaveBeenCalled();
    });

    it('reports the context when the connection test fails', async () => {
      testConnection.mockResolvedValue(false);
      await plugin.initialize(mockServer);

      await expect(handlerFor('kube_list')({ context: 'staging' })).rejects.toThrow(
        "Failed to connect to Kubernetes cluster (context 'arn:staging')",
      );
    });

    it('lists contexts from kubeconfig without connecting to a cluster', async () => {
      await plugin.initialize(mockServer);
      await handlerFor('kube_contexts')({});

      expect(testConnection).not.toHaveBeenCalled();
      expect(toolMocks.kube_contexts.execute).toHaveBeenCalled();
    });

    it('passes the context through getToolFunction and static executeCommand', async () => {
      await plugin.initialize(mockServer);
      await plugin.getToolFunction('kube_list')!({ context: 'staging' });
      expect(resolveContext).toHaveBeenLastCalledWith('staging');

      await KubernetesToolsPlugin.executeCommand('kube_get', { name: 'x', context: 'staging' });
      expect(resolveContext).toHaveBeenLastCalledWith('staging');
      expect(toolMocks.kube_get.execute).toHaveBeenLastCalledWith(
        { name: 'x' },
        expect.objectContaining({ config: expect.objectContaining({ context: 'arn:staging' }) }),
      );
    });
  });

  describe('Tool Execution', () => {
    it('should return undefined for non-existent tool', async () => {
      await plugin.initialize(mockServer);

      const toolFunction = plugin.getToolFunction('non-existent-tool');
      expect(toolFunction).toBeUndefined();
    });

    it('should handle client creation failures', async () => {
      ClientMock.mockImplementation(() => {
        throw new Error('Client creation failed');
      });

      await plugin.initialize(mockServer);

      await expect(handlerFor('kube_list')({})).rejects.toThrow('Client creation failed');
    });
  });
});
