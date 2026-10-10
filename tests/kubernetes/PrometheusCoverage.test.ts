import { EventEmitter } from 'node:events';
import * as http from 'http';
import type { KubernetesClient } from '../../src/kubernetes/KubernetesClient.js';
import { KubeMetricsTool } from '../../src/tools/kubernetes/KubeMetricsTool.js';

jest.mock('http', () => ({ request: jest.fn() }));

describe('Prometheus read coverage', () => {
  const params = {
    namespace: 'payments',
    diagnostics: false,
    fetchPodSpecs: false,
    prometheusQueries: ['up{token="private-query"}'],
  };

  function client(): KubernetesClient {
    return {
      getRaw: jest.fn(async (path: string) => ({
        items: path.endsWith('/nodes')
          ? [{ metadata: { name: 'node' }, usage: { cpu: '100m', memory: '64Mi' } }]
          : [],
      })),
      core: {
        listNamespacedService: jest.fn().mockResolvedValue({
          items: [
            {
              metadata: { name: 'prometheus', namespace: 'payments' },
              spec: { clusterIP: '127.0.0.1', ports: [{ port: 9090 }] },
            },
          ],
        }),
      },
    } as unknown as KubernetesClient;
  }

  function respond(statusCode: number, body: string): void {
    (http.request as jest.Mock).mockImplementation((_url, _options, callback) => {
      const response = Object.assign(new EventEmitter(), {
        statusCode,
        statusMessage: 'test response',
        setEncoding: jest.fn(),
      });
      return Object.assign(new EventEmitter(), {
        end: () => {
          callback(response);
          response.emit('data', body);
          response.emit('end');
        },
      });
    });
  }

  it.each<[number, string, string, boolean]>([
    [403, 'private-response', 'forbidden', false],
    [503, 'private-response', 'unavailable', false],
    [504, 'private-response', 'timeout', true],
    [200, 'private-invalid-json', 'unavailable', false],
    [200, '{"status":"error","error":"private-response"}', 'unavailable', false],
  ])(
    'reports failed Prometheus responses (%s) while retaining Kubernetes metrics',
    async (statusCode, body, reason, timedOut) => {
      respond(statusCode, body);
      const result = await new KubeMetricsTool().execute(params, client());
      expect(http.request).toHaveBeenCalled();
      expect(result.normalizedNodes[0].name).toBe('node');
      expect(result.coverage).toMatchObject({
        complete: false,
        timedOut,
        errors: [
          {
            reason,
            resource: { kind: 'Service', name: 'prometheus', namespace: 'payments' },
            ...(statusCode === 200 ? {} : { statusCode }),
          },
        ],
      });
      expect(JSON.stringify(result.coverage)).not.toContain('private-');
    },
  );

  it('reports a Prometheus transport timeout', async () => {
    (http.request as jest.Mock).mockImplementation(() => {
      const request = Object.assign(new EventEmitter(), {
        end: () =>
          request.emit('error', Object.assign(new Error('private-error'), { code: 'ETIMEDOUT' })),
      });
      return request;
    });
    const result = await new KubeMetricsTool().execute(params, client());
    expect(result.normalizedNodes).toHaveLength(1);
    expect(result.coverage).toMatchObject({
      complete: false,
      timedOut: true,
      errors: [{ reason: 'timeout' }],
    });
  });

  it('keeps successful empty Prometheus query results complete', async () => {
    respond(200, '{"status":"success","data":{"resultType":"vector","result":[]}}');
    const result = await new KubeMetricsTool().execute(params, client());
    expect(http.request).toHaveBeenCalled();
    expect(result.coverage).toMatchObject({ complete: true, errors: [] });
  });

  it('keeps successful Prometheus results when another query fails', async () => {
    respond(
      200,
      JSON.stringify({
        status: 'success',
        data: {
          resultType: 'vector',
          result: [{ metric: { __name__: 'up', node: 'node' }, value: [1, '1'] }],
        },
      }),
    );
    const successfulResponse = (http.request as jest.Mock).getMockImplementation()!;
    respond(503, 'private-response');
    (http.request as jest.Mock).mockImplementationOnce(successfulResponse);
    const result = await new KubeMetricsTool().execute(
      { ...params, prometheusQueries: ['up', 'failed_query'] },
      client(),
    );
    expect(http.request).toHaveBeenCalledTimes(2);
    expect(result.normalizedNodes[0].customMetrics).toMatchObject([{ name: 'up', value: 1 }]);
    expect(result.coverage).toMatchObject({
      complete: false,
      errors: [{ reason: 'unavailable', statusCode: 503 }],
    });
  });

  it('reports requested Prometheus queries with no discovered targets', async () => {
    const source = client();
    (source.core.listNamespacedService as jest.Mock).mockResolvedValue({ items: [] });
    const result = await new KubeMetricsTool().execute(params, source);
    expect(result.normalizedNodes).toHaveLength(1);
    expect(result.coverage).toMatchObject({ complete: false, errors: [{ reason: 'unavailable' }] });
  });
});
