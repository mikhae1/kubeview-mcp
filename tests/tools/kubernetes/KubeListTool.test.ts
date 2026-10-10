import { KubeListTool } from '../../../src/tools/kubernetes/KubeListTool';
import { KubernetesClient } from '../../../src/kubernetes/KubernetesClient';

const listFormattedMock = jest.fn();

jest.mock('../../../src/kubernetes/resources/PodOperations', () => ({
  PodOperations: jest.fn().mockImplementation(() => ({
    listFormatted: listFormattedMock,
  })),
}));

describe('KubeListTool', () => {
  let tool: KubeListTool;
  let client: KubernetesClient;

  beforeEach(() => {
    jest.clearAllMocks();
    listFormattedMock.mockReset();
    tool = new KubeListTool();
    client = {} as KubernetesClient;
  });

  it('defaults to pod listings when namespace is provided without resourceType', async () => {
    const podsResult = { items: [] };
    listFormattedMock.mockResolvedValue(podsResult);

    const result = await tool.execute({ namespace: 'does-not-exist' }, client);

    expect(result).toBe(podsResult);
    expect(listFormattedMock).toHaveBeenCalledWith({
      namespace: 'does-not-exist',
      labelSelector: undefined,
      fieldSelector: undefined,
    });
  });

  it('infers pod listings when only selectors are provided', async () => {
    listFormattedMock.mockResolvedValue({ items: [] });

    await tool.execute(
      { labelSelector: 'app=test', fieldSelector: 'status.phase=Running' },
      client,
    );

    expect(listFormattedMock).toHaveBeenCalledWith({
      namespace: undefined,
      labelSelector: 'app=test',
      fieldSelector: 'status.phase=Running',
    });
  });

  it('returns diagnostics when no resourceType or filters are provided', async () => {
    const diagnostics = { summary: { status: 'ok' } };
    const diagSpy = jest.spyOn(tool as any, 'getClusterDiagnostics').mockResolvedValue(diagnostics);

    const result = await tool.execute({}, client);

    expect(result).toMatchObject({ ...diagnostics, coverage: { complete: true, errors: [] } });
    expect(diagSpy).toHaveBeenCalledWith(client);
  });

  it('lists namespaced replicasets via apps API', async () => {
    const items = [{ metadata: { name: 'nginx-abc', namespace: 'default' } }];
    const listNamespacedReplicaSet = jest.fn().mockResolvedValue({ items });
    client = {
      apps: { listNamespacedReplicaSet },
    } as unknown as KubernetesClient;

    const result = await tool.execute(
      { resourceType: 'replicaset', namespace: 'default', labelSelector: 'app=nginx' },
      client,
    );

    expect(result).toEqual(items);
    expect(listNamespacedReplicaSet).toHaveBeenCalledWith({
      namespace: 'default',
      labelSelector: 'app=nginx',
      fieldSelector: undefined,
    });
  });

  it('lists replicasets across all namespaces when namespace is omitted', async () => {
    const items = [{ metadata: { name: 'nginx-abc', namespace: 'prod' } }];
    const listReplicaSetForAllNamespaces = jest.fn().mockResolvedValue({ items });
    client = {
      apps: { listReplicaSetForAllNamespaces },
    } as unknown as KubernetesClient;

    const result = await tool.execute({ resourceType: 'replicaset' }, client);

    expect(result).toEqual(items);
    expect(listReplicaSetForAllNamespaces).toHaveBeenCalledWith({
      labelSelector: undefined,
      fieldSelector: undefined,
    });
  });

  it('lists namespaced jobs via batch API', async () => {
    const items = [{ metadata: { name: 'backup', namespace: 'jobs' } }];
    const listNamespacedJob = jest.fn().mockResolvedValue({ items });
    client = {
      batch: { listNamespacedJob },
    } as unknown as KubernetesClient;

    const result = await tool.execute(
      { resourceType: 'job', namespace: 'jobs', fieldSelector: 'status.successful=1' },
      client,
    );

    expect(result).toEqual(items);
    expect(listNamespacedJob).toHaveBeenCalledWith({
      namespace: 'jobs',
      labelSelector: undefined,
      fieldSelector: 'status.successful=1',
    });
  });

  it('lists jobs across all namespaces when namespace is omitted', async () => {
    const items = [{ metadata: { name: 'backup', namespace: 'jobs' } }];
    const listJobForAllNamespaces = jest.fn().mockResolvedValue({ items });
    client = {
      batch: { listJobForAllNamespaces },
    } as unknown as KubernetesClient;

    const result = await tool.execute({ resourceType: 'job' }, client);

    expect(result).toEqual(items);
    expect(listJobForAllNamespaces).toHaveBeenCalledWith({
      labelSelector: undefined,
      fieldSelector: undefined,
    });
  });
});
