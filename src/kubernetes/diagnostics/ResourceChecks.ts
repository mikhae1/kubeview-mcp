/** Existing kube_get checks, kept separate from richer diagnosis semantics. */
export interface ResourceFinding {
  severity: 'info' | 'warning' | 'critical';
  reason: string;
  message: string;
  recommendation?: string;
}
export function inspectPodBasics(
  pod: any,
  args: { namespace: string; name: string; restartThreshold: number },
): ResourceFinding[] {
  const findings: ResourceFinding[] = [];
  const phase = (pod as any).status?.phase;
  if (phase === 'Pending') {
    findings.push({
      severity: 'warning',
      reason: 'Pending',
      message: `Pod ${args.namespace}:${args.name} is Pending`,
      recommendation:
        'Check scheduling: node selector/affinity, taints/tolerations, and resource requests.',
    });
  }
  if (phase === 'Unknown') {
    findings.push({
      severity: 'critical',
      reason: 'UnknownPhase',
      message: `Pod ${args.namespace}:${args.name} is in Unknown phase`,
      recommendation: 'Check node status and kubelet connectivity.',
    });
  }

  const statuses = (pod as any).status?.containerStatuses || [];
  for (const cs of statuses) {
    const restarts = cs.restartCount || 0;
    if (restarts >= args.restartThreshold) {
      findings.push({
        severity: 'warning',
        reason: 'HighRestarts',
        message: `Container ${cs.name} restarted ${restarts} times`,
        recommendation: 'Check container logs and probe configs; investigate crash causes.',
      });
    }
    const waiting = cs.state?.waiting?.reason;
    if (waiting === 'CrashLoopBackOff' || waiting === 'ImagePullBackOff') {
      findings.push({
        severity: 'critical',
        reason: waiting,
        message: `Container ${cs.name} is ${waiting}`,
        recommendation:
          waiting === 'CrashLoopBackOff'
            ? 'Inspect logs, entrypoint/command, configs, and resource limits.'
            : 'Verify image name/tag, registry access, and imagePullSecrets.',
      });
    }
    const lastTerm = cs.lastState?.terminated;
    if (lastTerm?.reason === 'OOMKilled') {
      findings.push({
        severity: 'critical',
        reason: 'OOMKilled',
        message: `Container ${cs.name} was OOMKilled`,
        recommendation: 'Increase memory limit or reduce memory usage.',
      });
    }
    if (!cs.ready) {
      findings.push({
        severity: 'warning',
        reason: 'ContainerNotReady',
        message: `Container ${cs.name} is not Ready`,
        recommendation: 'Check readiness probe and dependencies.',
      });
    }
  }

  return findings;
}
export function inspectDeploymentBasics(deployment: any): ResourceFinding[] {
  const findings: ResourceFinding[] = [];
  const desired = (deployment as any)?.spec?.replicas ?? 1;
  const available = (deployment as any)?.status?.availableReplicas ?? 0;
  const ready = (deployment as any)?.status?.readyReplicas ?? 0;
  if (available < desired) {
    findings.push({
      severity: ready === 0 ? 'critical' : 'warning',
      reason: 'InsufficientAvailableReplicas',
      message: `Available replicas ${available}/${desired} (ready ${ready})`,
      recommendation: 'Check pod failures, image pulls, probes, and node capacity.',
    });
  }
  const conditions = (deployment as any)?.status?.conditions || [];
  const progressing = conditions.find((c: any) => c.type === 'Progressing');
  if (progressing && progressing.status === 'False') {
    findings.push({
      severity: 'critical',
      reason: progressing.reason || 'ProgressingFalse',
      message: progressing.message || 'Deployment is not progressing',
      recommendation: 'Investigate rollout history, events, and ReplicaSet status.',
    });
  }
  const availableCond = conditions.find((c: any) => c.type === 'Available');
  if (availableCond && availableCond.status === 'False') {
    findings.push({
      severity: 'critical',
      reason: availableCond.reason || 'AvailableFalse',
      message: availableCond.message || 'Deployment is not available',
    });
  }
  return findings;
}
