export const WORKLOAD_KINDS = [
  'Pod',
  'Deployment',
  'StatefulSet',
  'DaemonSet',
  'ReplicaSet',
  'Job',
  'CronJob',
] as const;
export type WorkloadKind = (typeof WORKLOAD_KINDS)[number];

export interface DiagnoseInput {
  resourceType?: string;
  name: string;
  namespace?: string;
  includeLogs?: boolean;
  timeoutMs?: number;
}
export interface ResourceRef {
  kind: string;
  name: string;
  namespace: string;
  uid?: string;
}
export interface DiagnosticFinding {
  reason: string;
  severity: 'info' | 'warning' | 'critical';
  resource: ResourceRef;
  message: string;
  evidenceRefs: string[];
  nextChecks: string[];
  historical: boolean;
  container?: string;
  timestamp?: string;
  possibleCause?: string;
}
export interface DiagnosticEvidence {
  id: string;
  type: 'resource' | 'event' | 'dependency' | 'log';
  resource: ResourceRef;
  details: Record<string, unknown>;
}
export interface CollectionError {
  operation: string;
  resource: ResourceRef;
  reason: 'forbidden' | 'not_found' | 'timeout' | 'unavailable';
  statusCode?: number;
}
export interface CollectionCoverage {
  complete: boolean;
  timedOut: boolean;
  resourcesInspected: number;
  errors: CollectionError[];
  truncations: string[];
}
export interface DiagnoseResult {
  target: ResourceRef;
  context: string;
  observedAt: string;
  health: 'healthy' | 'degraded' | 'unknown';
  summary: string;
  findings: DiagnosticFinding[];
  evidence: DiagnosticEvidence[];
  coverage: CollectionCoverage;
}

// Only used internally. Raw API objects never become diagnostic evidence.
export interface CollectedWorkload {
  kind: WorkloadKind;
  object: any;
  historical: boolean;
}
export function resourceRef(kind: string, object: any, namespace: string): ResourceRef {
  return {
    kind,
    name: object.metadata?.name ?? '',
    namespace: object.metadata?.namespace ?? namespace,
    ...(object.metadata?.uid ? { uid: object.metadata.uid } : {}),
  };
}
export function resourceId(ref: ResourceRef): string {
  return `${ref.kind}/${ref.namespace}/${ref.name}${ref.uid ? `@${ref.uid}` : ''}`;
}
