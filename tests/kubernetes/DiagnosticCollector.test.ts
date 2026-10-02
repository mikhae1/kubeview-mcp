import { KubeDiagnoseTool } from '../../src/tools/kubernetes/KubeDiagnoseTool.js';
import {
  normalizeWorkloadKind,
  selectorToString,
} from '../../src/kubernetes/diagnostics/DiagnosticCollector.js';
import type { KubernetesClient } from '../../src/kubernetes/KubernetesClient.js';
import { MCPServer } from '../../src/server/MCPServer.js';

const ns = 'payments';
function resource(kind: string, name: string, owner?: string): any {
  return {
    kind,
    metadata: {
      name,
      namespace: ns,
      uid: `${name}-uid`,
      creationTimestamp: '2026-10-01T00:00:00Z',
      ...(owner ? { ownerReferences: [{ uid: owner, controller: true }] } : {}),
    },
    spec: {},
    status: {},
  };
}
function pod(name = 'p', owner?: string): any {
  const p = resource('Pod', name, owner);
  p.spec = { containers: [{ name: 'app' }] };
  p.status = {
    phase: 'Running',
    conditions: [{ type: 'Ready', status: 'True', lastTransitionTime: '2026-10-01T01:00:00Z' }],
    containerStatuses: [{ name: 'app', ready: true, restartCount: 0, state: { running: {} } }],
  };
  return p;
}
function controller(kind: string, name = 'app', owner?: string): any {
  const obj = resource(kind, name, owner);
  obj.spec = {
    replicas: 1,
    selector: { matchLabels: { app: 'app' } },
    template: { spec: { containers: [{ name: 'app' }] } },
  };
  obj.status = {
    readyReplicas: 1,
    availableReplicas: 1,
    updatedReplicas: 1,
    desiredNumberScheduled: 1,
    numberReady: 1,
    updatedNumberScheduled: 1,
  };
  if (kind === 'CronJob') {
    obj.spec = {
      schedule: '* * * * *',
      jobTemplate: { spec: { template: { spec: { containers: [] } } } },
    };
    obj.status = { active: [] };
  }
  if (kind === 'Job')
    obj.status = { conditions: [{ type: 'Complete', status: 'True' }], succeeded: 1 };
  return obj;
}
function mockClient(target: any): any {
  const get = () => jest.fn().mockResolvedValue(target);
  const list = () => jest.fn().mockResolvedValue({ items: [] });
  return {
    getCurrentNamespace: jest.fn().mockReturnValue(ns),
    getCurrentContext: jest.fn().mockReturnValue('test-context'),
    core: {
      readNamespacedPod: get(),
      listNamespacedPod: list(),
      listNamespacedEvent: list(),
      readNamespacedPodLog: jest.fn().mockResolvedValue('2026-10-01T00:00:00Z log evidence'),
      readNamespacedConfigMap: jest.fn().mockResolvedValue({ data: {} }),
      readNamespacedSecret: jest.fn().mockResolvedValue({ data: {} }),
      readNamespacedPersistentVolumeClaim: jest
        .fn()
        .mockResolvedValue({ status: { phase: 'Bound' } }),
      readNamespacedService: jest.fn().mockResolvedValue({}),
    },
    apps: {
      readNamespacedDeployment: get(),
      readNamespacedStatefulSet: get(),
      readNamespacedDaemonSet: get(),
      readNamespacedReplicaSet: get(),
      listNamespacedReplicaSet: list(),
    },
    batch: { readNamespacedJob: get(), readNamespacedCronJob: get(), listNamespacedJob: list() },
  };
}
const tool = new KubeDiagnoseTool();
const run = (client: any, kind = 'pod', extra: any = {}) =>
  tool.execute({ resourceType: kind, name: 'app', ...extra }, client as KubernetesClient);

describe('diagnostic collector', () => {
  it.each(['Pod', 'Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'Job', 'CronJob'])(
    'diagnoses a healthy %s',
    async (kind) => {
      const target = kind === 'Pod' ? pod() : controller(kind);
      const client = mockClient(target);
      const result = await run(client, kind.toUpperCase() + 'S');
      expect(result).toMatchObject({
        target: { kind, namespace: ns },
        context: 'test-context',
        health: 'healthy',
        coverage: { complete: true, resourcesInspected: 1 },
      });
      expect(result.findings.some((f) => f.severity !== 'info')).toBe(false);
      expect(client.core.readNamespacedPodLog).not.toHaveBeenCalled();
    },
  );
  it('validates parameters and supported resource types', async () => {
    expect(normalizeWorkloadKind('STATEFULSETS')).toBe('StatefulSet');
    await expect(run(mockClient(pod()), 'service')).rejects.toThrow('Unsupported');
    await expect(run(mockClient(pod()), '')).rejects.toThrow();
    await expect(run(mockClient(pod()), 'pod', { name: ' ' })).rejects.toThrow();
    await expect(run(mockClient(pod()), 'pod', { timeoutMs: 60001 })).rejects.toThrow();
    await expect(run(mockClient(pod()), 'pod', { includeLogs: 'true' })).rejects.toThrow();
  });
  it('defaults name-only requests to a Pod in the current namespace', async () => {
    const name = 'monitor-eks-aid-847484f765-4hwzz';
    const client = mockClient(pod(name));
    const result = await tool.execute({ name }, client);
    expect(result).toMatchObject({
      target: { kind: 'Pod', name, namespace: ns },
      health: 'healthy',
    });
    expect(client.core.readNamespacedPod).toHaveBeenCalledWith({ name, namespace: ns });
    expect(client.apps.readNamespacedDeployment).not.toHaveBeenCalled();
  });
  it('uses the current namespace, falls back to default, and reads the target once', async () => {
    const client = mockClient(pod());
    client.getCurrentNamespace.mockReturnValue(undefined);
    await run(client);
    expect(client.core.readNamespacedPod).toHaveBeenCalledTimes(1);
    expect(client.core.readNamespacedPod).toHaveBeenCalledWith({
      namespace: 'default',
      name: 'app',
    });
  });
  it('serializes all selector expressions', () => {
    expect(
      selectorToString({
        matchLabels: { app: 'a' },
        matchExpressions: [
          { key: 'tier', operator: 'In', values: ['api', 'worker'] },
          { key: 'env', operator: 'NotIn', values: ['dev'] },
          { key: 'present', operator: 'Exists' },
          { key: 'absent', operator: 'DoesNotExist' },
        ],
      }),
    ).toBe('app=a,tier in (api,worker),env notin (dev),present,!absent');
  });
  it('traces multiple ReplicaSets by owner UID and excludes overlapping labels', async () => {
    const target = controller('Deployment');
    target.spec.selector.matchExpressions = [{ key: 'tier', operator: 'Exists' }];
    const old = controller('ReplicaSet', 'old', target.metadata.uid);
    old.spec.replicas = 0;
    old.status = { readyReplicas: 0 };
    const current = controller('ReplicaSet', 'new', target.metadata.uid);
    const stranger = controller('ReplicaSet', 'stranger', 'other-owner');
    const client = mockClient(target);
    client.apps.listNamespacedReplicaSet.mockResolvedValue({ items: [old, current, stranger] });
    client.core.listNamespacedPod.mockImplementation(async () => ({
      items: [
        pod('owned', current.metadata.uid),
        pod('other', 'other-owner'),
        {
          ...pod('non-controller'),
          metadata: {
            name: 'non-controller',
            uid: 'other',
            ownerReferences: [{ uid: current.metadata.uid, controller: false }],
          },
        },
      ],
    }));
    const result = await run(client, 'deployment');
    expect(client.apps.listNamespacedReplicaSet).toHaveBeenCalledWith(
      expect.objectContaining({ labelSelector: 'app=app,tier' }),
    );
    expect(
      result.evidence
        .filter((e) => e.type === 'resource')
        .map((e) => e.resource.name)
        .sort(),
    ).toEqual(['app', 'new', 'old', 'owned']);
    expect(result.health).toBe('healthy');
  });
  it('follows list pagination and flags unvisited pages at the scan limit', async () => {
    const target = controller('ReplicaSet');
    const client = mockClient(target);
    client.core.listNamespacedPod
      .mockResolvedValueOnce({
        items: [pod('one', target.metadata.uid)],
        metadata: { _continue: 'next' },
      })
      .mockResolvedValueOnce({ items: [pod('two', target.metadata.uid)] });
    expect((await run(client, 'replicaset')).coverage.resourcesInspected).toBe(3);
    expect(client.core.listNamespacedPod.mock.calls[1][0]._continue).toBe('next');
    client.core.listNamespacedPod.mockResolvedValue({
      items: Array.from({ length: 50 }, (_, i) => pod(`unrelated-${i}`, 'wrong')),
      metadata: { _continue: 'more' },
    });
    const result = await run(client, 'replicaset');
    expect(result.coverage.complete).toBe(false);
    expect(result.coverage.truncations.join(' ')).toContain('unvisited');
  });
  it('bounds related resources to 50', async () => {
    const target = controller('ReplicaSet');
    const client = mockClient(target);
    client.core.listNamespacedPod.mockResolvedValue({
      items: Array.from({ length: 60 }, (_, i) => pod(`p-${i}`, target.metadata.uid)),
    });
    const result = await run(client, 'replicaset');
    expect(result.coverage.resourcesInspected).toBe(51);
    expect(result.coverage.complete).toBe(false);
  });
  it('uses UID-correlated events, sorts them, and keeps counts and readiness recovery', async () => {
    const client = mockClient(pod());
    const event = (uid: string, timestamp: string, reason: string) => ({
      metadata: { uid: reason },
      involvedObject: { uid },
      lastTimestamp: timestamp,
      count: 3,
      type: 'Warning',
      reason,
      message: reason,
    });
    client.core.listNamespacedEvent.mockResolvedValue({
      items: [
        event('p-uid', '2026-10-01T00:00:00Z', 'OldFailure'),
        event('wrong', '2026-10-01T03:00:00Z', 'Unrelated'),
        event('p-uid', '2026-10-01T02:00:00Z', 'Unhealthy'),
      ],
    });
    const result = await run(client);
    expect(client.core.listNamespacedEvent).toHaveBeenCalledWith({
      namespace: ns,
      fieldSelector: 'involvedObject.uid=p-uid',
      limit: 50,
    });
    expect(result.evidence.filter((e) => e.type === 'event').map((e) => e.details.reason)).toEqual([
      'Unhealthy',
      'OldFailure',
    ]);
    expect(result.evidence.find((e) => e.type === 'event')?.details.count).toBe(3);
    expect(result.findings.find((f) => f.reason === 'OldFailure')?.historical).toBe(true);
    expect(result.findings.find((f) => f.reason === 'Unhealthy')?.historical).toBe(false);
  });
  it('returns at most 50 events and reports truncated event pages', async () => {
    const target = controller('ReplicaSet');
    const client = mockClient(target);
    client.core.listNamespacedPod.mockResolvedValue({ items: [pod('one', target.metadata.uid)] });
    client.core.listNamespacedEvent.mockImplementation(async ({ fieldSelector }: any) => ({
      items: Array.from({ length: 30 }, (_, i) => ({
        metadata: { uid: `${fieldSelector}-${i}` },
        involvedObject: { uid: fieldSelector.split('=')[1] },
        type: 'Normal',
        lastTimestamp: `2026-10-01T00:00:${String(i).padStart(2, '0')}Z`,
      })),
      metadata: { _continue: 'more' },
    }));
    const result = await run(client, 'replicaset');
    expect(result.evidence.filter((e) => e.type === 'event')).toHaveLength(50);
    expect(result.coverage.truncations.join(' ')).toContain('50');
    expect(result.coverage.truncations.join(' ')).toContain('unvisited');
  });
  it('deduplicates required dependencies, checks keys, and never returns values or literal env', async () => {
    const target = pod();
    target.spec.containers[0].env = [
      { name: 'LITERAL', value: 'private-literal' },
      { name: 'PASSWORD', valueFrom: { secretKeyRef: { name: 'db', key: 'password' } } },
      { name: 'API', valueFrom: { secretKeyRef: { name: 'db', key: 'missing' } } },
      { name: 'CONFIG', valueFrom: { configMapKeyRef: { name: 'config', key: 'endpoint' } } },
    ];
    target.spec.containers[0].envFrom = [{ secretRef: { name: 'db' } }];
    target.spec.volumes = [
      {
        projected: {
          sources: [
            { secret: { name: 'db', items: [{ key: 'password', path: 'pw' }] } },
            { configMap: { name: 'config', items: [{ key: 'binary', path: 'file' }] } },
          ],
        },
      },
    ];
    target.spec.imagePullSecrets = [{ name: 'registry' }];
    const client = mockClient(target);
    client.core.readNamespacedSecret.mockResolvedValue({ data: { password: 'private-secret' } });
    client.core.readNamespacedConfigMap.mockResolvedValue({
      data: { endpoint: 'private-config' },
      binaryData: { binary: 'private-binary' },
    });
    const result = await run(client);
    expect(client.core.readNamespacedSecret).toHaveBeenCalledTimes(2);
    expect(client.core.readNamespacedConfigMap).toHaveBeenCalledTimes(1);
    expect(result.findings.filter((f) => f.reason === 'MissingDependencyKey')).toHaveLength(1);
    expect(result.evidence.find((e) => e.resource.name === 'config')?.details.keyPresence).toEqual({
      endpoint: true,
      binary: true,
    });
    for (const value of ['private-secret', 'private-config', 'private-binary', 'private-literal'])
      expect(JSON.stringify(result)).not.toContain(value);
  });
  it('distinguishes confirmed missing required references from optional references and forbidden reads', async () => {
    const target = pod();
    target.spec.containers[0].envFrom = [
      { secretRef: { name: 'required' } },
      { configMapRef: { name: 'optional', optional: true } },
    ];
    const client = mockClient(target);
    client.core.readNamespacedSecret.mockRejectedValue({ code: 404 });
    client.core.readNamespacedConfigMap.mockRejectedValue({ code: 404 });
    let result = await run(client);
    expect(result.findings.filter((f) => f.reason === 'MissingDependency')).toHaveLength(1);
    expect(result.coverage.complete).toBe(false);
    expect(result.coverage.errors).toEqual([
      expect.objectContaining({
        reason: 'not_found',
        resource: { kind: 'Secret', name: 'required', namespace: ns },
      }),
    ]);
    client.core.readNamespacedSecret.mockRejectedValue({ code: 403 });
    result = await run(client);
    expect(result.findings.some((f) => f.reason === 'MissingDependency')).toBe(false);
    expect(result.coverage.errors).toEqual([
      expect.objectContaining({ reason: 'forbidden', statusCode: 403 }),
    ]);
    expect(result.health).toBe('unknown');
  });
  it('inspects bound/unbound PVCs and the StatefulSet governing Service', async () => {
    const target = controller('StatefulSet');
    target.spec.serviceName = 'headless';
    const p = pod('p', target.metadata.uid);
    p.spec.volumes = [{ persistentVolumeClaim: { claimName: 'data' } }];
    const client = mockClient(target);
    client.core.listNamespacedPod.mockResolvedValue({ items: [p] });
    client.core.readNamespacedService.mockRejectedValue({ code: 404 });
    client.core.readNamespacedPersistentVolumeClaim.mockResolvedValue({
      status: { phase: 'Pending' },
    });
    const result = await run(client, 'statefulset');
    expect(result.findings.map((f) => f.reason)).toEqual(
      expect.arrayContaining(['MissingDependency', 'UnboundPVC']),
    );
  });
  it('collects bounded current and previous logs only from failing containers', async () => {
    const target = pod();
    target.status.containerStatuses[0] = {
      name: 'app',
      ready: false,
      restartCount: 1,
      state: { waiting: { reason: 'CrashLoopBackOff' } },
      lastState: { terminated: { reason: 'Error', exitCode: 1 } },
    };
    target.status.containerStatuses.push({ name: 'healthy', ready: true, state: { running: {} } });
    const client = mockClient(target);
    const result = await run(client);
    expect(client.core.readNamespacedPodLog).toHaveBeenCalledTimes(2);
    expect(client.core.readNamespacedPodLog).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'p',
        container: 'app',
        previous: true,
        timestamps: true,
        follow: false,
        tailLines: 50,
        limitBytes: 8192,
      }),
    );
    expect(
      result.findings
        .find((f) => f.reason === 'CrashLoopBackOff')
        ?.evidenceRefs.filter((id) => id.startsWith('log:')),
    ).toHaveLength(2);
    client.core.readNamespacedPodLog.mockClear();
    await run(client, 'pod', { includeLogs: false });
    expect(client.core.readNamespacedPodLog).not.toHaveBeenCalled();
  });
  it('limits log reads, bytes, and masks evidence when enabled', async () => {
    const target = pod();
    target.status.containerStatuses = Array.from({ length: 10 }, (_, i) => ({
      name: `c-${i}`,
      ready: false,
      state: { running: {} },
    }));
    const client = mockClient(target);
    client.core.readNamespacedPodLog.mockResolvedValue(
      'password: secretvalue\n' + 'x'.repeat(10000),
    );
    const previous = process.env.MCP_HIDE_SENSITIVE;
    process.env.MCP_HIDE_SENSITIVE = 'true';
    try {
      const result = await run(client);
      const logs = result.evidence.filter((e) => e.type === 'log');
      expect(logs).toHaveLength(8);
      for (const log of logs)
        expect(Buffer.byteLength(String(log.details.text))).toBeLessThanOrEqual(8192);
      expect(JSON.stringify(result)).not.toContain('secretvalue');
      expect(result.coverage.complete).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.MCP_HIDE_SENSITIVE;
      else process.env.MCP_HIDE_SENSITIVE = previous;
    }
  });
  it('reports unavailable previous logs while preserving findings', async () => {
    const target = pod();
    target.status.containerStatuses = [
      {
        name: 'app',
        ready: false,
        restartCount: 1,
        state: { waiting: { reason: 'CrashLoopBackOff' } },
        lastState: { terminated: { exitCode: 1 } },
      },
    ];
    const client = mockClient(target);
    client.core.readNamespacedPodLog.mockImplementation(async ({ previous }: any) => {
      if (previous) throw { code: 400 };
      return 'current';
    });
    const result = await run(client);
    expect(result.health).toBe('degraded');
    expect(result.coverage.errors).toEqual([
      expect.objectContaining({ operation: 'get previous logs', reason: 'unavailable' }),
    ]);
  });
  it('turns target lookup failures into tool errors without leaking API bodies', async () => {
    const client = mockClient(pod());
    client.core.readNamespacedPod.mockRejectedValue({ code: 404, body: { secret: 'private' } });
    await expect(run(client)).rejects.toThrow('get target');
    client.core.readNamespacedPod.mockRejectedValue({ code: 403 });
    await expect(run(client)).rejects.toThrow('forbidden');
    client.core.readNamespacedPod.mockImplementation(() => new Promise(() => undefined));
    await expect(run(client, 'pod', { timeoutMs: 10 })).rejects.toThrow('timeout');
  });
  it('returns partial results by the deadline, does not schedule later reads, and observes late rejection', async () => {
    const target = pod();
    target.spec.containers[0].envFrom = [{ secretRef: { name: 'slow' } }];
    const client = mockClient(target);
    let rejectLate!: (value: unknown) => void;
    client.core.readNamespacedSecret.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectLate = reject;
        }),
    );
    const result = await run(client, 'pod', { timeoutMs: 20 });
    expect(result.coverage).toMatchObject({ complete: false, timedOut: true });
    expect(result.coverage.errors).toEqual([expect.objectContaining({ reason: 'timeout' })]);
    expect(client.core.listNamespacedEvent).not.toHaveBeenCalled();
    const snapshot = JSON.stringify(result);
    rejectLate(new Error('late failure'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(JSON.stringify(result)).toBe(snapshot);
  });
  it('uses at most four concurrent requests', async () => {
    const target = pod();
    target.spec.containers[0].envFrom = Array.from({ length: 12 }, (_, i) => ({
      secretRef: { name: `s-${i}` },
    }));
    const client = mockClient(target);
    let active = 0;
    let max = 0;
    client.core.readNamespacedSecret.mockImplementation(async () => {
      active++;
      max = Math.max(max, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active--;
      return { data: {} };
    });
    await run(client);
    expect(max).toBe(4);
  });
  it('keeps completed Job failures and retry Pod failures historical', async () => {
    const target = controller('Job');
    const failed = pod('failed', target.metadata.uid);
    failed.status.phase = 'Failed';
    const client = mockClient(target);
    client.core.listNamespacedPod.mockResolvedValue({ items: [failed] });
    expect((await run(client, 'job')).health).toBe('healthy');
    target.status = { failed: 1, active: 1 };
    const result = await run(client, 'job');
    expect(result.health).toBe('healthy');
    expect(result.findings.find((f) => f.reason === 'PodFailed')?.historical).toBe(true);
  });
  it('inspects active CronJob Jobs and only the three newest finished Jobs', async () => {
    const target = controller('CronJob');
    const active = controller('Job', 'active', target.metadata.uid);
    active.status = { active: 1 };
    const finished = Array.from({ length: 5 }, (_, i) => {
      const job = controller('Job', `job-${i}`, target.metadata.uid);
      job.metadata.creationTimestamp = new Date(`2026-10-01T00:0${i}:00Z`);
      if (i < 4) job.status = { conditions: [{ type: 'Failed', status: 'True' }] };
      return job;
    });
    const client = mockClient(target);
    client.batch.listNamespacedJob.mockResolvedValue({
      items: [active, ...finished, controller('Job', 'unrelated', 'wrong-owner')],
    });
    const result = await run(client, 'cronjob');
    expect(
      result.evidence
        .filter((e) => e.type === 'resource')
        .map((e) => e.resource.name)
        .sort(),
    ).toEqual(['active', 'app', 'job-2', 'job-3', 'job-4']);
    expect(result.findings.filter((f) => f.reason === 'JobFailed').every((f) => f.historical)).toBe(
      true,
    );
    expect(result.health).toBe('healthy');
  });
  it('reports the latest CronJob failure but treats older failed Jobs as history', async () => {
    const target = controller('CronJob');
    const latest = controller('Job', 'latest', target.metadata.uid);
    latest.metadata.creationTimestamp = '2026-10-01T02:00:00Z';
    latest.status = {
      conditions: [{ type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded' }],
    };
    const old = controller('Job', 'old', target.metadata.uid);
    old.status = latest.status;
    const client = mockClient(target);
    client.batch.listNamespacedJob.mockResolvedValue({ items: [old, latest] });
    let result = await run(client, 'cronjob');
    expect(result.health).toBe('degraded');
    expect(result.findings.find((f) => f.resource.name === 'latest')?.historical).toBe(false);
    expect(result.findings.find((f) => f.resource.name === 'old')?.historical).toBe(true);
    target.spec.suspend = true;
    result = await run(client, 'cronjob');
    expect(result.health).toBe('healthy');
  });
  it('does not degrade successful Pods for references that were removed after completion', async () => {
    const target = pod();
    target.status.phase = 'Succeeded';
    target.spec.containers[0].envFrom = [{ configMapRef: { name: 'removed' } }];
    const client = mockClient(target);
    client.core.readNamespacedConfigMap.mockRejectedValue({ code: 404 });
    const result = await run(client);
    expect(result.findings.find((f) => f.reason === 'MissingDependency')?.historical).toBe(true);
    expect(result.health).not.toBe('degraded');
  });
  it('leaves health unknown when the controller has not observed the current generation', async () => {
    const target = controller('Deployment');
    target.metadata.generation = 2;
    target.status.observedGeneration = 1;
    const result = await run(mockClient(target), 'deployment');
    expect(result.health).toBe('unknown');
    expect(result.coverage.complete).toBe(true);
  });
  it('reports failed probes using container readiness and correlated events', async () => {
    const target = pod();
    target.status.containerStatuses[0].ready = false;
    const client = mockClient(target);
    client.core.listNamespacedEvent.mockResolvedValue({
      items: [
        {
          metadata: { uid: 'probe-event' },
          involvedObject: { uid: target.metadata.uid },
          type: 'Warning',
          reason: 'Unhealthy',
          message: 'Readiness probe failed',
          lastTimestamp: '2026-10-01T02:00:00Z',
        },
      ],
    });
    const result = await run(client);
    expect(result.findings.map((f) => f.reason)).toEqual(
      expect.arrayContaining(['Unhealthy', 'ContainerNotReady']),
    );
    expect(result.health).toBe('degraded');
  });
  it('returns at most 50 lines even when a log response has no trailing newline', async () => {
    const target = pod();
    target.status.containerStatuses[0].ready = false;
    const client = mockClient(target);
    client.core.readNamespacedPodLog.mockResolvedValue(
      Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n'),
    );
    const result = await run(client);
    expect(
      String(result.evidence.find((e) => e.type === 'log')?.details.text).split('\n'),
    ).toHaveLength(50);
  });
  it('validates input and output through the MCP boundary', async () => {
    const server = new MCPServer({ skipGracefulShutdown: true, skipTransportErrorHandling: true });
    const client = mockClient(pod());
    server.registerTool(tool.tool, (params) => tool.execute(params, client));
    try {
      await expect(
        server.executeTool('kube_diagnose', { resourceType: 'pod', name: 'p' }),
      ).resolves.toMatchObject({ health: 'healthy' });
      await expect(server.executeTool('kube_diagnose', { name: 'p' })).resolves.toMatchObject({
        target: { kind: 'Pod', name: 'p' },
        health: 'healthy',
      });
      await expect(server.executeTool('kube_diagnose', { resourceType: 'pod' })).rejects.toThrow();
      await expect(
        server.executeTool('kube_diagnose', { resourceType: 'pod', name: 'p', timeoutMs: 0 }),
      ).rejects.toThrow();
    } finally {
      await server.stop();
    }
  });
});
