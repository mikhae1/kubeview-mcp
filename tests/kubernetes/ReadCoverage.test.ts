import { ReadCoverage } from '../../src/kubernetes/diagnostics/ReadCoverage.js';
import type { KubernetesClient } from '../../src/kubernetes/KubernetesClient.js';

describe('per-call read coverage', () => {
  it.each([
    [{ statusCode: 403 }, 'forbidden', false],
    [{ response: { statusCode: 401 } }, 'forbidden', false],
    [{ body: { code: 404 } }, 'not_found', false],
    [{ code: 'ETIMEDOUT' }, 'timeout', true],
    [{ statusCode: 503 }, 'unavailable', false],
  ])(
    'records caught API errors without exposing the response body',
    async (error, reason, timedOut) => {
      const tracker = new ReadCoverage();
      const client = tracker.client({
        core: {
          readNamespacedSecret: jest
            .fn()
            .mockRejectedValue({ ...error, message: 'private credential' }),
        },
      } as unknown as KubernetesClient);
      await client.core
        .readNamespacedSecret({ name: 'config', namespace: 'payments' })
        .catch(() => undefined);
      expect(tracker.coverage).toMatchObject({
        complete: false,
        timedOut,
        errors: [
          {
            reason,
            operation: 'core.readNamespacedSecret',
            resource: { kind: 'Secret', name: 'config', namespace: 'payments' },
          },
        ],
      });
      expect(JSON.stringify(tracker.coverage)).not.toContain('private credential');
    },
  );

  it('keeps trackers independent when calls share an API client', async () => {
    const api = {
      listNamespacedPod: jest.fn().mockImplementation(async ({ namespace }) => {
        if (namespace === 'denied') throw { statusCode: 403 };
        return { items: [{ kind: 'Pod', metadata: { uid: 'one', name: 'api', namespace } }] };
      }),
    };
    const source = { core: api } as unknown as KubernetesClient;
    const failed = new ReadCoverage();
    const successful = new ReadCoverage();
    await Promise.all([
      failed
        .client(source)
        .core.listNamespacedPod({ namespace: 'denied' })
        .catch(() => undefined),
      successful.client(source).core.listNamespacedPod({ namespace: 'allowed' }),
    ]);
    expect(source.core).toBe(api);
    expect(successful.coverage).toMatchObject({
      complete: true,
      errors: [],
      resourcesInspected: 1,
    });
    expect(failed.coverage.errors).toHaveLength(1);
  });

  it('reports unvisited pages and deduplicates resources across reads', async () => {
    const tracker = new ReadCoverage();
    const client = tracker.client({
      getRaw: jest.fn().mockResolvedValue({
        metadata: { continue: 'private-token' },
        items: [{ metadata: { uid: 'one', name: 'api' } }],
      }),
    } as unknown as KubernetesClient);
    await client.getRaw('/api/v1/pods?limit=1&continue=private-token');
    await client.getRaw('/api/v1/pods?limit=1&continue=private-token');
    expect(tracker.coverage).toMatchObject({ complete: false, resourcesInspected: 1 });
    expect(tracker.coverage.truncations).toEqual(['GET /api/v1/pods has unvisited pages.']);
    expect(JSON.stringify(tracker.coverage)).not.toContain('private-token');
  });

  it('identifies cluster-scoped Namespace read failures without inventing a namespace scope', async () => {
    const tracker = new ReadCoverage();
    const client = tracker.client({
      getRaw: jest.fn().mockRejectedValue({ statusCode: 403 }),
    } as unknown as KubernetesClient);
    await client.getRaw('/api/v1/namespaces?limit=1').catch(() => undefined);
    expect(tracker.coverage.errors[0].resource).toEqual({
      kind: 'namespaces',
      name: '*',
      namespace: '*',
    });
  });
});
