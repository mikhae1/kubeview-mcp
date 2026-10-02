import {
  diagnoseWorkload,
  eventTimestamp,
  rankFindings,
} from '../../src/kubernetes/diagnostics/DiagnosticRules.js';
import {
  inspectPodBasics,
  inspectDeploymentBasics,
} from '../../src/kubernetes/diagnostics/ResourceChecks.js';
import { type WorkloadKind } from '../../src/kubernetes/diagnostics/types.js';

function findings(kind: WorkloadKind, spec: any, status: any, historical = false) {
  return diagnoseWorkload(
    {
      kind,
      historical,
      object: { metadata: { name: 'app', uid: 'u', namespace: 'ns', generation: 2 }, spec, status },
    },
    'ns',
  );
}
const ready = {
  name: 'app',
  ready: true,
  restartCount: 0,
  state: { running: { startedAt: '2026-10-01T00:00:00Z' } },
};

describe('diagnostic rules', () => {
  it.each([
    ['Pod', {}, { phase: 'Running', containerStatuses: [ready] }],
    ['Deployment', { replicas: 2 }, { readyReplicas: 2, availableReplicas: 2, updatedReplicas: 2 }],
    ['StatefulSet', { replicas: 2 }, { readyReplicas: 2, updatedReplicas: 2 }],
    ['DaemonSet', {}, { desiredNumberScheduled: 2, numberReady: 2, updatedNumberScheduled: 2 }],
    ['ReplicaSet', { replicas: 2 }, { readyReplicas: 2 }],
    ['Job', {}, { conditions: [{ type: 'Complete', status: 'True' }], failed: 2, succeeded: 1 }],
    ['CronJob', { schedule: '* * * * *' }, { lastScheduleTime: '2026-10-01T00:00:00Z' }],
  ])('accepts healthy %s', (kind, spec, status) => {
    expect(findings(kind as WorkloadKind, spec, status)).toEqual([]);
  });

  it.each(['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet'] as WorkloadKind[])(
    'detects unavailable %s replicas',
    (kind) => {
      expect(
        findings(
          kind,
          { replicas: 2 },
          { desiredNumberScheduled: 2, numberReady: 0, readyReplicas: 0, availableReplicas: 0 },
        ),
      ).toEqual(expect.arrayContaining([expect.objectContaining({ severity: 'critical' })]));
    },
  );
  it.each(['Deployment', 'StatefulSet', 'ReplicaSet'] as WorkloadKind[])(
    'respects zero replicas for %s',
    (kind) => {
      expect(
        findings(
          kind,
          { replicas: 0 },
          {
            readyReplicas: 0,
            availableReplicas: 0,
            conditions: [{ type: 'Available', status: 'False' }],
          },
        ),
      ).toEqual([]);
    },
  );
  it('handles scheduling, init failures, configuration errors, and nonzero exits', () => {
    const result = findings(
      'Pod',
      {},
      {
        phase: 'Pending',
        conditions: [
          {
            type: 'PodScheduled',
            status: 'False',
            reason: 'Unschedulable',
            message: 'insufficient cpu',
          },
        ],
        initContainerStatuses: [
          {
            name: 'init',
            ready: false,
            state: {
              terminated: { reason: 'Error', exitCode: 1, finishedAt: '2026-10-01T01:00:00Z' },
            },
          },
        ],
        containerStatuses: [
          {
            name: 'app',
            ready: false,
            state: { waiting: { reason: 'CreateContainerConfigError', message: 'secret absent' } },
          },
        ],
      },
    );
    expect(result.map((f) => f.reason)).toEqual(
      expect.arrayContaining(['Unschedulable', 'ContainerExited', 'CreateContainerConfigError']),
    );
    expect(result.find((f) => f.reason === 'ContainerExited')?.timestamp).toBe(
      '2026-10-01T01:00:00Z',
    );
  });
  it.each(['CrashLoopBackOff', 'ImagePullBackOff', 'ErrImagePull', 'InvalidImageName'])(
    'detects %s',
    (reason) => {
      expect(
        findings(
          'Pod',
          {},
          {
            phase: 'Running',
            containerStatuses: [{ name: 'app', ready: false, state: { waiting: { reason } } }],
          },
        ),
      ).toEqual(
        expect.arrayContaining([expect.objectContaining({ reason, severity: 'critical' })]),
      );
    },
  );
  it('marks recovered OOM and restart counts as historical information', () => {
    const result = findings(
      'Pod',
      {},
      {
        phase: 'Running',
        containerStatuses: [
          {
            ...ready,
            restartCount: 8,
            lastState: {
              terminated: {
                reason: 'OOMKilled',
                exitCode: 137,
                finishedAt: '2026-10-01T00:00:00Z',
              },
            },
          },
        ],
      },
    );
    expect(result).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: 'OOMKilled', historical: true, severity: 'info' }),
      ]),
    );
    expect(result.every((f) => f.historical && f.severity === 'info')).toBe(true);
  });
  it('handles current OOM, eviction, readiness, successful init containers, and successful Pods', () => {
    expect(
      findings(
        'Pod',
        {},
        {
          phase: 'Running',
          containerStatuses: [
            {
              ...ready,
              ready: false,
              state: { terminated: { reason: 'OOMKilled', exitCode: 137 } },
            },
          ],
        },
      ).map((f) => f.reason),
    ).toContain('OOMKilled');
    expect(
      findings('Pod', {}, { phase: 'Failed', reason: 'Evicted', message: 'node pressure' }).map(
        (f) => f.reason,
      ),
    ).toContain('Evicted');
    expect(
      findings(
        'Pod',
        {},
        { phase: 'Running', containerStatuses: [{ ...ready, ready: false }] },
      ).map((f) => f.reason),
    ).toContain('ContainerNotReady');
    expect(
      findings(
        'Pod',
        {},
        {
          phase: 'Running',
          containerStatuses: [ready],
          initContainerStatuses: [
            { name: 'init', ready: false, state: { terminated: { exitCode: 0 } } },
          ],
        },
      ),
    ).toEqual([]);
    expect(
      findings('Pod', {}, { phase: 'Succeeded', containerStatuses: [{ ready: false }] }),
    ).toEqual([]);
  });
  it('treats retries as informational until a Job reports failure', () => {
    expect(findings('Job', {}, { failed: 1, active: 1 })[0]).toMatchObject({
      reason: 'JobRetrying',
      severity: 'info',
    });
    expect(
      findings(
        'Job',
        {},
        { conditions: [{ type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded' }] },
      )[0],
    ).toMatchObject({ reason: 'BackoffLimitExceeded', severity: 'critical' });
  });
  it.each(['Job', 'CronJob'] as WorkloadKind[])('respects intentional %s suspension', (kind) => {
    expect(findings(kind, { suspend: true }, { failed: 2 })[0]).toMatchObject({
      reason: 'Suspended',
      severity: 'info',
    });
  });
  it('respects partitioned and OnDelete StatefulSet updates', () => {
    expect(
      findings(
        'StatefulSet',
        { replicas: 4, updateStrategy: { rollingUpdate: { partition: 2 } } },
        { readyReplicas: 4, updatedReplicas: 2 },
      ),
    ).toEqual([]);
    expect(
      findings(
        'StatefulSet',
        {
          replicas: 4,
          ordinals: { start: 3 },
          updateStrategy: { rollingUpdate: { partition: 5 } },
        },
        { readyReplicas: 4, updatedReplicas: 2 },
      ),
    ).toEqual([]);
    expect(
      findings(
        'StatefulSet',
        { replicas: 4, updateStrategy: { type: 'OnDelete' } },
        { readyReplicas: 4, updatedReplicas: 0 },
      ),
    ).toEqual([]);
  });
  it('distinguishes ordinary rollout progress from stalled rollout', () => {
    expect(
      findings(
        'Deployment',
        { replicas: 2 },
        { readyReplicas: 2, availableReplicas: 2, updatedReplicas: 1 },
      )[0],
    ).toMatchObject({ reason: 'RolloutInProgress', severity: 'info' });
    expect(
      findings(
        'Deployment',
        { replicas: 2 },
        {
          readyReplicas: 2,
          availableReplicas: 2,
          conditions: [
            { type: 'Progressing', status: 'False', reason: 'ProgressDeadlineExceeded' },
          ],
        },
      )[0],
    ).toMatchObject({ reason: 'ProgressDeadlineExceeded', severity: 'critical' });
    expect(
      findings('Deployment', { replicas: 2 }, { observedGeneration: 1, readyReplicas: 0 })[0],
    ).toMatchObject({ reason: 'StatusPending', severity: 'info' });
  });
  it('preserves existing kube_get checks while diagnosis handles recovery differently', () => {
    const pod = {
      status: {
        phase: 'Running',
        containerStatuses: [{ ...ready, lastState: { terminated: { reason: 'OOMKilled' } } }],
      },
    };
    expect(
      inspectPodBasics(pod, { name: 'p', namespace: 'n', restartThreshold: 5 })[0],
    ).toMatchObject({
      reason: 'OOMKilled',
      severity: 'critical',
      message: 'Container app was OOMKilled',
    });
    expect(
      inspectDeploymentBasics({
        spec: { replicas: 2 },
        status: { readyReplicas: 1, availableReplicas: 1 },
      })[0],
    ).toMatchObject({
      reason: 'InsufficientAvailableReplicas',
      message: 'Available replicas 1/2 (ready 1)',
    });
  });
  it('ranks direct failure evidence ahead of generic symptoms', () => {
    const result = findings(
      'Pod',
      {},
      {
        phase: 'Pending',
        containerStatuses: [{ name: 'app', state: { waiting: { reason: 'ErrImagePull' } } }],
      },
    );
    expect(rankFindings(result)[0].reason).toBe('ErrImagePull');
  });
  it('uses event series timestamps when no eventTime is available', () => {
    expect(eventTimestamp({ series: { lastObservedTime: new Date('2026-10-01T00:00:00Z') } })).toBe(
      '2026-10-01T00:00:00.000Z',
    );
  });
});
