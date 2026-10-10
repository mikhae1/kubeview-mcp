import { KubeListTool } from '../../../src/tools/kubernetes/KubeListTool.js';
import { GetResourceTool } from '../../../src/tools/kubernetes/GetResourceTool.js';
import { MetricOperations } from '../../../src/kubernetes/resources/MetricOperations.js';
import type { KubernetesClient } from '../../../src/kubernetes/KubernetesClient.js';

const emptyList = () => jest.fn().mockResolvedValue({ items: [] });
function overviewClient(): KubernetesClient {
  return {
    config: {},
    getCurrentContext: () => 'test',
    getCurrentCluster: () => ({ name: 'test', server: 'https://cluster' }),
    getRaw: jest.fn().mockResolvedValue({ major: '1', minor: '35' }),
    core: Object.fromEntries(
      [
        'listNode',
        'listNamespace',
        'listPodForAllNamespaces',
        'listServiceForAllNamespaces',
        'listPersistentVolume',
        'listPersistentVolumeClaimForAllNamespaces',
        'listEventForAllNamespaces',
        'listResourceQuotaForAllNamespaces',
        'listLimitRangeForAllNamespaces',
        'listSecretForAllNamespaces',
      ].map((name) => [name, emptyList()]),
    ),
    apps: Object.fromEntries(
      [
        'listDeploymentForAllNamespaces',
        'listReplicaSetForAllNamespaces',
        'listStatefulSetForAllNamespaces',
        'listDaemonSetForAllNamespaces',
      ].map((name) => [name, emptyList()]),
    ),
    autoscaling: { listHorizontalPodAutoscalerForAllNamespaces: emptyList() },
    networking: { listNetworkPolicyForAllNamespaces: emptyList() },
  } as unknown as KubernetesClient;
}

describe('diagnostic collection gaps', () => {
  beforeEach(() => {
    jest
      .spyOn(MetricOperations.prototype, 'getMetricsWithOptions')
      .mockResolvedValue({ normalizedNodes: [], normalizedPods: [] });
  });

  it('distinguishes forbidden sources from successful empty lists in cluster overview', async () => {
    const client = overviewClient();
    (client.apps.listDeploymentForAllNamespaces as jest.Mock).mockRejectedValue({
      statusCode: 403,
    });
    const result = await new KubeListTool().execute({}, client);
    expect(result.coverage).toMatchObject({
      complete: false,
      errors: [{ reason: 'forbidden', resource: { kind: 'Deployment' } }],
    });
    expect(result.health.overallStatus).toBe('unknown');
    expect(result.insights.summary.overallRecommendation).not.toContain('appears healthy');
    expect(result.nodes.total).toBe(0);
  });

  it('retains confirmed failures even when another source is unavailable', async () => {
    const client = overviewClient();
    (client.core.listNode as jest.Mock).mockResolvedValue({
      items: [
        {
          metadata: { name: 'node' },
          status: { conditions: [{ type: 'Ready', status: 'False' }] },
        },
      ],
    });
    (client.apps.listDeploymentForAllNamespaces as jest.Mock).mockRejectedValue({
      statusCode: 503,
    });
    const result = await new KubeListTool().execute({}, client);
    expect(result.health.overallStatus).toBe('critical');
    expect(result.health.issues[0].type).toBe('node_health');
    expect(result.coverage.complete).toBe(false);
  });

  it('marks successful empty coverage as complete and never invents missing network policies after a denied read', async () => {
    const client = overviewClient();
    const tool = new KubeListTool();
    expect((await tool.execute({}, client)).coverage).toMatchObject({ complete: true, errors: [] });
    (client.core.listNamespace as jest.Mock).mockResolvedValue({
      items: [{ metadata: { name: 'payments' } }],
    });
    (client.networking.listNetworkPolicyForAllNamespaces as jest.Mock).mockRejectedValue({
      statusCode: 403,
    });
    const result = await tool.execute({}, client);
    expect(
      result.security.warnings.some((warning: any) => warning.type === 'missing_network_policies'),
    ).toBe(false);
    expect(result.security.overallStatus).toBe('unknown');
  });

  it('reports capped warning-event pages instead of claiming complete coverage', async () => {
    const client = overviewClient();
    (client.core.listEventForAllNamespaces as jest.Mock).mockResolvedValue({
      metadata: { continue: 'next' },
      items: [],
    });
    const result = await new KubeListTool().execute({}, client);
    expect(result.coverage.complete).toBe(false);
    expect(result.coverage.truncations).toContain(
      'core.listEventForAllNamespaces has unvisited pages.',
    );
  });

  it('does not assert missing network policies from a partial policy list', async () => {
    const client = overviewClient();
    (client.core.listNamespace as jest.Mock).mockResolvedValue({
      items: [{ metadata: { name: 'payments' } }],
    });
    (client.networking.listNetworkPolicyForAllNamespaces as jest.Mock).mockResolvedValue({
      metadata: { continue: 'next' },
      items: [],
    });
    const result = await new KubeListTool().execute({}, client);
    expect(result.coverage.complete).toBe(false);
    expect(
      result.security.warnings.some((warning: any) => warning.type === 'missing_network_policies'),
    ).toBe(false);
  });

  it('does not assert a ConfigMap is unused when pod references have unvisited pages', async () => {
    const client = {
      config: {},
      getCurrentNamespace: () => 'payments',
      core: {
        readNamespacedConfigMap: jest
          .fn()
          .mockResolvedValue({ metadata: { name: 'config' }, data: {} }),
        listNamespacedPod: jest
          .fn()
          .mockResolvedValue({ metadata: { continue: 'next' }, items: [] }),
      },
    } as unknown as KubernetesClient;
    const result = await new GetResourceTool().execute(
      { resourceType: 'configmap', name: 'config', includeEvents: false },
      client,
    );
    expect(result.coverage.complete).toBe(false);
    expect(result.diagnostics.health).toBe('unknown');
    expect(
      result.diagnostics.findings.some(
        (finding: any) => finding.reason === 'UnreferencedConfigMap',
      ),
    ).toBe(false);
  });

  it('does not treat a forbidden referenced role as a missing role', async () => {
    const client = {
      getCurrentNamespace: () => 'payments',
      rbac: {
        readNamespacedRoleBinding: jest.fn().mockResolvedValue({
          metadata: { name: 'binding' },
          roleRef: { kind: 'Role', name: 'reader' },
          subjects: [{}],
        }),
        readNamespacedRole: jest.fn().mockRejectedValue({ statusCode: 403 }),
      },
    } as unknown as KubernetesClient;
    const result = await new GetResourceTool().execute(
      { resourceType: 'rolebinding', name: 'binding', includeEvents: false },
      client,
    );
    expect(result.related.roleExists).toBeUndefined();
    expect(result.diagnostics).toMatchObject({ health: 'unknown', findings: [] });
    expect(result.coverage.errors[0].reason).toBe('forbidden');
    expect(result.coverage.skippedReads).toContain(
      'Event collection disabled by includeEvents=false.',
    );
  });

  it('still reports a confirmed missing referenced role', async () => {
    const client = {
      getCurrentNamespace: () => 'payments',
      rbac: {
        readNamespacedRoleBinding: jest.fn().mockResolvedValue({
          metadata: { name: 'binding' },
          roleRef: { kind: 'Role', name: 'reader' },
          subjects: [{}],
        }),
        readNamespacedRole: jest.fn().mockRejectedValue({ statusCode: 404 }),
      },
    } as unknown as KubernetesClient;
    const result = await new GetResourceTool().execute(
      { resourceType: 'rolebinding', name: 'binding', includeEvents: false },
      client,
    );
    expect(result.related.roleExists).toBe(false);
    expect(result.diagnostics.health).toBe('critical');
    expect(result.diagnostics.findings[0].reason).toBe('MissingReferencedRole');
  });

  it('records denied Service endpoint reads without inventing NoReadyEndpoints', async () => {
    const service = {
      metadata: { name: 'api', namespace: 'payments' },
      spec: { selector: { app: 'api' } },
    };
    const client = {
      config: {},
      getCurrentNamespace: () => 'payments',
      core: {
        readNamespacedService: jest.fn().mockResolvedValue(service),
        readNamespacedEndpoints: jest.fn().mockRejectedValue({ statusCode: 403 }),
        listNamespacedPod: emptyList(),
      },
    } as unknown as KubernetesClient;
    const result = await new GetResourceTool().execute(
      { resourceType: 'service', name: 'api', includeEvents: false },
      client,
    );
    expect(result.coverage.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ reason: 'forbidden' })]),
    );
    expect(
      result.diagnostics.findings.some((finding: any) => finding.reason === 'NoReadyEndpoints'),
    ).toBe(false);
    expect(result.diagnostics.health).toBe('unknown');
  });

  it('records a failed events read on a generic resource and keeps primary read failures as tool errors', async () => {
    const client = {
      getCurrentNamespace: () => 'payments',
      getRaw: jest.fn().mockImplementation(async (path) => {
        if (path === '/api/v1')
          return { resources: [{ name: 'nodes', kind: 'Node', namespaced: false }] };
        return { metadata: { name: 'node' }, kind: 'Node' };
      }),
      core: { listNamespacedEvent: jest.fn().mockRejectedValue({ statusCode: 403 }) },
    } as unknown as KubernetesClient;
    const tool = new GetResourceTool();
    const result = await tool.execute({ resourceType: 'node', name: 'node' }, client);
    expect(result.diagnostics.health).toBe('unknown');
    expect(result.coverage.errors[0].reason).toBe('forbidden');
    (client.getRaw as jest.Mock).mockRejectedValue(new Error('primary API unavailable'));
    await expect(tool.execute({ resourceType: 'node', name: 'node' }, client)).rejects.toThrow(
      'primary API unavailable',
    );
  });
});
