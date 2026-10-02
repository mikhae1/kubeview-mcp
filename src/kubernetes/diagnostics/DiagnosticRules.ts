import { inspectDeploymentBasics, inspectPodBasics } from './ResourceChecks.js';
import {
  resourceId,
  resourceRef,
  type CollectedWorkload,
  type DiagnosticFinding,
  type ResourceRef,
} from './types.js';

const FAILURE_REASONS = new Set([
  'CrashLoopBackOff',
  'ImagePullBackOff',
  'ErrImagePull',
  'ErrImageNeverPull',
  'InvalidImageName',
  'ImageInspectError',
  'CreateContainerConfigError',
  'CreateContainerError',
  'RunContainerError',
  'PreCreateHookError',
  'PreStartHookError',
]);
export function containerStatuses(pod: any): any[] {
  return [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])];
}
export function failingContainer(pod: any, status: any): boolean {
  if (pod.status?.phase === 'Succeeded' || pod.metadata?.deletionTimestamp) return false;
  const terminated = status.state?.terminated;
  return (
    FAILURE_REASONS.has(status.state?.waiting?.reason) ||
    Boolean(terminated && (terminated.exitCode !== 0 || terminated.reason === 'OOMKilled')) ||
    Boolean(status.state?.running && !status.ready)
  );
}
export function terminalCondition(object: any, type: string): boolean {
  return (object.status?.conditions ?? []).some((c: any) => c.type === type && c.status === 'True');
}
export function isFinishedJob(object: any): boolean {
  return terminalCondition(object, 'Complete') || terminalCondition(object, 'Failed');
}
export function eventTimestamp(event: any): string | undefined {
  const value =
    event.eventTime ??
    event.series?.lastObservedTime ??
    event.lastTimestamp ??
    event.firstTimestamp ??
    event.metadata?.creationTimestamp;
  return value instanceof Date ? value.toISOString() : value ? String(value) : undefined;
}

export function diagnoseWorkload(
  workload: CollectedWorkload,
  namespace: string,
): DiagnosticFinding[] {
  const { kind, object, historical } = workload;
  const ref = resourceRef(kind, object, namespace);
  const findings: DiagnosticFinding[] = [];
  const add = (
    reason: string,
    severity: DiagnosticFinding['severity'],
    message: string,
    nextChecks: string[] = [],
    extra: Partial<DiagnosticFinding> = {},
  ) => {
    findings.push({
      reason,
      severity,
      message,
      resource: ref,
      evidenceRefs: [resourceId(ref)],
      nextChecks,
      historical,
      ...extra,
    });
  };
  const status = object.status ?? {};
  const spec = object.spec ?? {};
  const conditions = status.conditions ?? [];
  if (object.metadata?.deletionTimestamp) {
    add('Terminating', 'info', `${kind} is terminating.`);
    return findings;
  }
  if (!Object.keys(status).length) {
    add('StatusPending', 'info', 'Resource has not reported status yet.');
    return findings;
  }
  if (kind === 'Pod') {
    if (status.phase === 'Succeeded') return findings;
    const scheduled = conditions.find(
      (c: any) => c.type === 'PodScheduled' && c.status === 'False',
    );
    if (scheduled) {
      add(
        scheduled.reason || 'Unschedulable',
        'warning',
        scheduled.message || 'Pod cannot be scheduled.',
        ['Inspect requests, node selectors and affinity, taints/tolerations, and PVC binding.'],
      );
    } else {
      // Reuse kube_get's phase checks without inheriting its historical OOM/readiness policy.
      for (const finding of inspectPodBasics(object, {
        namespace: ref.namespace,
        name: ref.name,
        restartThreshold: 5,
      })) {
        if (finding.reason === 'Pending' || finding.reason === 'UnknownPhase') {
          add(
            finding.reason,
            finding.severity,
            finding.message,
            finding.recommendation ? [finding.recommendation] : [],
          );
        }
      }
    }
    if (status.reason === 'Evicted')
      add('Evicted', 'critical', status.message || 'Pod was evicted.', [
        'Inspect node pressure and eviction events.',
      ]);
    else if (status.phase === 'Failed')
      add('PodFailed', 'critical', status.message || 'Pod has failed.');
    for (const cs of containerStatuses(object)) {
      const extra = { container: cs.name };
      const waiting = cs.state?.waiting;
      if (FAILURE_REASONS.has(waiting?.reason)) {
        add(
          waiting.reason,
          'critical',
          waiting.message || `Container ${cs.name} is ${waiting.reason}.`,
          [
            waiting.reason.includes('Image')
              ? 'Verify image reference, registry access, and image-pull Secrets.'
              : 'Inspect container logs, command, configuration references, and probes.',
          ],
          extra,
        );
      }
      const term = cs.state?.terminated;
      const last = cs.lastState?.terminated;
      if (term && (term.exitCode !== 0 || term.reason === 'OOMKilled')) {
        add(
          term.reason === 'OOMKilled' ? 'OOMKilled' : 'ContainerExited',
          'critical',
          `Container ${cs.name} terminated: ${term.reason || 'Error'} (exit ${term.exitCode}).`,
          [
            term.reason === 'OOMKilled'
              ? 'Compare memory limits with usage and investigate memory growth.'
              : 'Inspect container logs and entrypoint.',
          ],
          { ...extra, timestamp: asTimestamp(term.finishedAt) },
        );
      }
      if (last && (last.exitCode !== 0 || last.reason === 'OOMKilled')) {
        const recovered = Boolean(cs.ready && cs.state?.running);
        add(
          last.reason === 'OOMKilled' ? 'OOMKilled' : 'PreviousContainerExit',
          recovered ? 'info' : 'warning',
          `Previous instance of ${cs.name} terminated: ${last.reason || 'Error'} (exit ${last.exitCode}).${recovered ? ' The container has recovered.' : ''}`,
          [
            last.reason === 'OOMKilled'
              ? 'Inspect memory limits and previous-instance logs.'
              : 'Inspect previous-instance logs.',
          ],
          {
            ...extra,
            historical: historical || recovered,
            timestamp: asTimestamp(last.finishedAt),
          },
        );
      }
      const completedInit =
        (status.initContainerStatuses ?? []).includes(cs) && term?.exitCode === 0;
      if (!cs.ready && !completedInit && !term && !FAILURE_REASONS.has(waiting?.reason)) {
        add(
          'ContainerNotReady',
          'warning',
          `Container ${cs.name} is not ready.`,
          ['Inspect readiness probes and dependencies.'],
          extra,
        );
      }
      if ((cs.restartCount ?? 0) >= 5)
        add(
          'HighRestarts',
          cs.ready ? 'info' : 'warning',
          `Container ${cs.name} restarted ${cs.restartCount} times.`,
          ['Inspect restart timestamps and previous-instance logs.'],
          { ...extra, historical: historical || Boolean(cs.ready) },
        );
    }
    if (
      !containerStatuses(object).length &&
      status.phase === 'Running' &&
      !conditions.some((c: any) => c.type === 'Ready' && c.status === 'True')
    ) {
      add('PodNotReady', 'warning', 'Running Pod has not reported readiness.');
    }
    return findings;
  }
  if (kind === 'CronJob') {
    if (spec.suspend) add('Suspended', 'info', 'CronJob is intentionally suspended.');
    return findings;
  }
  if (kind === 'Job') {
    if (terminalCondition(object, 'Complete')) return findings;
    if (spec.suspend) {
      add('Suspended', 'info', 'Job is intentionally suspended.');
      return findings;
    }
    const failure = conditions.find(
      (c: any) => (c.type === 'Failed' || c.type === 'FailureTarget') && c.status === 'True',
    );
    if (failure)
      add(failure.reason || 'JobFailed', 'critical', failure.message || 'Job has failed.', [
        'Inspect failed Pods and Job retry/deadline settings.',
      ]);
    else if (status.failed > 0)
      add(
        'JobRetrying',
        'info',
        `Job has ${status.failed} failed attempt(s) but has not reported terminal failure.`,
      );
    return findings;
  }
  const desired = kind === 'DaemonSet' ? status.desiredNumberScheduled : (spec.replicas ?? 1);
  if (desired === 0) return findings;
  if (
    status.observedGeneration !== undefined &&
    object.metadata?.generation !== undefined &&
    status.observedGeneration < object.metadata.generation
  ) {
    add('StatusPending', 'info', 'Controller has not observed the latest specification yet.');
    return findings;
  }
  if (kind === 'Deployment') {
    for (const f of inspectDeploymentBasics(object))
      add(f.reason, f.severity, f.message, f.recommendation ? [f.recommendation] : []);
  } else {
    const ready = kind === 'DaemonSet' ? (status.numberReady ?? 0) : (status.readyReplicas ?? 0);
    if (desired === undefined)
      add('StatusPending', 'info', 'Controller has not reported its desired replica count.');
    else if (ready < desired)
      add(
        'InsufficientReadyReplicas',
        ready === 0 ? 'critical' : 'warning',
        `Ready replicas ${ready}/${desired}.`,
        ['Inspect owned Pods and controller events.'],
      );
  }
  for (const c of conditions) {
    if (c.type === 'ReplicaFailure' && c.status === 'True')
      add(
        c.reason || 'ReplicaFailure',
        'critical',
        c.message || 'Controller cannot create replicas.',
        ['Inspect controller events and required references.'],
      );
  }
  const updated = kind === 'DaemonSet' ? status.updatedNumberScheduled : status.updatedReplicas;
  const partition =
    kind === 'StatefulSet' ? (spec.updateStrategy?.rollingUpdate?.partition ?? 0) : 0;
  const expectedUpdated =
    kind === 'StatefulSet'
      ? Math.max(0, (desired ?? 0) - Math.max(0, partition - (spec.ordinals?.start ?? 0)))
      : desired;
  const strategy =
    kind === 'StatefulSet'
      ? spec.updateStrategy?.type
      : (spec.updateStrategy?.type ?? spec.strategy?.type);
  if (
    kind !== 'ReplicaSet' &&
    strategy !== 'OnDelete' &&
    updated !== undefined &&
    expectedUpdated !== undefined &&
    updated < expectedUpdated
  ) {
    add(
      'RolloutInProgress',
      'info',
      `Updated replicas ${updated}/${expectedUpdated}; rollout is in progress.`,
    );
  }
  return findings;
}

function asTimestamp(value: unknown): string | undefined {
  return value instanceof Date ? value.toISOString() : value ? String(value) : undefined;
}

export function diagnoseWarningEvent(
  event: any,
  ref: ResourceRef,
  id: string,
  historical: boolean,
): DiagnosticFinding | undefined {
  if (event.type !== 'Warning') return undefined;
  return {
    reason: event.reason || 'WarningEvent',
    severity: historical ? 'info' : 'warning',
    resource: ref,
    message: event.message || 'Kubernetes reported a warning.',
    evidenceRefs: [id],
    nextChecks: [
      'Inspect the referenced resource and verify whether the event is still applicable.',
    ],
    historical,
    timestamp: eventTimestamp(event),
  };
}
export function rankFindings(findings: DiagnosticFinding[]): DiagnosticFinding[] {
  const severity = { critical: 0, warning: 1, info: 2 };
  const symptoms = new Set([
    'Pending',
    'ContainerNotReady',
    'PodNotReady',
    'InsufficientReadyReplicas',
    'InsufficientAvailableReplicas',
  ]);
  return findings.sort(
    (a, b) =>
      Number(a.historical) - Number(b.historical) ||
      (a.severity === 'info' ? 2 : Number(symptoms.has(a.reason))) -
        (b.severity === 'info' ? 2 : Number(symptoms.has(b.reason))) ||
      severity[a.severity] - severity[b.severity] ||
      resourceId(a.resource).localeCompare(resourceId(b.resource)) ||
      a.reason.localeCompare(b.reason),
  );
}
