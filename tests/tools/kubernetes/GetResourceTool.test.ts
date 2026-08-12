import { GetResourceTool } from '../../../src/tools/kubernetes/GetResourceTool.js';
import { KubernetesClient } from '../../../src/kubernetes/KubernetesClient.js';
import { MCPServer } from '../../../src/server/MCPServer.js';

const getServiceMock = jest.fn();
const getFormattedMock = jest.fn();
const listEventsMock = jest.fn();

jest.mock('../../../src/kubernetes/resources/ServiceOperations.js', () => ({
  ServiceOperations: jest.fn().mockImplementation(() => ({
    get: getServiceMock,
    getFormatted: getFormattedMock,
    getEndpoints: jest.fn(),
  })),
}));

describe('GetResourceTool', () => {
  let tool: GetResourceTool;
  let client: KubernetesClient;

  beforeEach(() => {
    jest.clearAllMocks();
    tool = new GetResourceTool();
    client = {
      getCurrentNamespace: jest.fn().mockReturnValue('default'),
      core: {
        listNamespacedEvent: listEventsMock,
        listNamespacedPod: jest.fn().mockResolvedValue({ items: [] }),
      },
    } as unknown as KubernetesClient;

    getServiceMock.mockResolvedValue({
      metadata: { name: 'hit-web-chart', namespace: 'ci1' },
      spec: { type: 'ClusterIP' },
      status: {},
    });
    getFormattedMock.mockResolvedValue({
      resourceType: 'service',
      metadata: { name: 'hit-web-chart', namespace: 'ci1' },
      spec: { type: 'ClusterIP' },
      status: {},
    });
    listEventsMock.mockResolvedValue({ items: [] });
  });

  it('accepts kind as an alias for resourceType', async () => {
    const result = await tool.execute(
      { kind: 'service', name: 'hit-web-chart', namespace: 'ci1' },
      client,
    );

    expect(getServiceMock).toHaveBeenCalledWith('hit-web-chart', { namespace: 'ci1' });
    expect(result.metadata.name).toBe('hit-web-chart');
  });

  it('accepts aliases through the MCP JSON Schema validation boundary', async () => {
    const server = new MCPServer({ skipGracefulShutdown: true });
    server.registerTool(tool.tool, async (params) => params);
    try {
      await expect(
        server.executeTool('kube_get', { kind: 'service', name: 'hit-web-chart' }),
      ).resolves.toMatchObject({ kind: 'service' });
      await expect(
        server.executeTool('kube_get', { resource: 'events', namespace: 'ci1' }),
      ).resolves.toMatchObject({ resource: 'events' });
    } finally {
      await server.stop();
    }
  });

  it('accepts resource as an alias for resourceType', async () => {
    await tool.execute({ resource: 'services', name: 'hit-web-chart', namespace: 'ci1' }, client);

    expect(getServiceMock).toHaveBeenCalledWith('hit-web-chart', { namespace: 'ci1' });
  });

  it('lists events when resource alias is events and no name is provided', async () => {
    listEventsMock.mockResolvedValue({
      items: [
        {
          metadata: { namespace: 'ci1' },
          type: 'Warning',
          reason: 'FailedScheduling',
          message: '0/3 nodes are available',
          count: 1,
        },
      ],
    });

    const result = await tool.execute({ resource: 'events', namespace: 'ci1' }, client);

    expect(listEventsMock).toHaveBeenCalledWith({
      namespace: 'ci1',
      fieldSelector: undefined,
      limit: 50,
    });
    expect(result.resourceType).toBe('event');
    expect(result.total).toBe(1);
  });
});
