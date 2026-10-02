import type { KubernetesClient } from '../KubernetesClient.js';
import { isSensitiveMaskEnabled, maskTextForSensitiveValues } from '../../utils/SensitiveData.js';
import {
  containerStatuses,
  diagnoseWarningEvent,
  diagnoseWorkload,
  eventTimestamp,
  failingContainer,
  isFinishedJob,
  rankFindings,
  terminalCondition,
} from './DiagnosticRules.js';
import {
  resourceId,
  resourceRef,
  type CollectedWorkload,
  type CollectionCoverage,
  type DiagnoseInput,
  type DiagnoseResult,
  type DiagnosticEvidence,
  type DiagnosticFinding,
  type ResourceRef,
  type WorkloadKind,
} from './types.js';

const MAX_RELATED = 50;
const MAX_EVENTS = 50;
const MAX_LOGS = 8;
const MAX_DEPENDENCIES = 100;
const MAX_LIST_SCAN = 200;

export function normalizeWorkloadKind(value: string): WorkloadKind {
  const kinds: Record<string, WorkloadKind> = {
    pod: 'Pod',
    deployment: 'Deployment',
    statefulset: 'StatefulSet',
    daemonset: 'DaemonSet',
    replicaset: 'ReplicaSet',
    job: 'Job',
    cronjob: 'CronJob',
  };
  const normalized = value.toLowerCase();
  const kind = kinds[normalized] ?? kinds[normalized.replace(/s$/, '')];
  if (!kind) throw new Error(`Unsupported diagnostic resource type: ${value}`);
  return kind;
}
export function selectorToString(selector: any): string | undefined {
  const parts = Object.entries(selector?.matchLabels ?? {}).map(
    ([key, value]) => `${key}=${value}`,
  );
  for (const expression of selector?.matchExpressions ?? []) {
    switch (expression.operator) {
      case 'In':
        parts.push(`${expression.key} in (${(expression.values ?? []).join(',')})`);
        break;
      case 'NotIn':
        parts.push(`${expression.key} notin (${(expression.values ?? []).join(',')})`);
        break;
      case 'Exists':
        parts.push(expression.key);
        break;
      case 'DoesNotExist':
        parts.push(`!${expression.key}`);
        break;
    }
  }
  return parts.length ? parts.join(',') : undefined;
}
function ownedBy(object: any, owner: any): boolean {
  return Boolean(
    owner.metadata?.uid &&
      (object.metadata?.ownerReferences ?? []).some(
        (ref: any) => ref.uid === owner.metadata.uid && ref.controller === true,
      ),
  );
}
function statusCode(error: any): number | undefined {
  const code =
    error?.code ??
    error?.statusCode ??
    error?.response?.statusCode ??
    error?.response?.status ??
    error?.body?.code;
  const numeric = Number(code);
  return Number.isFinite(numeric) ? numeric : undefined;
}
function safeText(value: unknown, maxBytes = 2048): string {
  let text = value instanceof Date ? value.toISOString() : String(value ?? '');
  if (isSensitiveMaskEnabled()) text = maskTextForSensitiveValues(text);
  return Buffer.from(text)
    .subarray(0, maxBytes)
    .toString('utf8')
    .replace(/\uFFFD$/, '');
}
interface DependencyUse {
  ref: ResourceRef;
  source: ResourceRef;
  optional: boolean;
  key?: string;
  historical: boolean;
}

/** Per-call collector: bounded reads, no shared state or raw configuration in results. */
export class DiagnosticCollector {
  private readonly deadline: number;
  private readonly coverage: CollectionCoverage = {
    complete: true,
    timedOut: false,
    resourcesInspected: 0,
    errors: [],
    truncations: [],
  };
  private readonly workloads: CollectedWorkload[] = [];
  private readonly evidence: DiagnosticEvidence[] = [];
  private readonly findings: DiagnosticFinding[] = [];
  private readonly dependencies = new Map<string, DependencyUse[]>();

  constructor(
    private readonly client: KubernetesClient,
    private readonly input: DiagnoseInput,
  ) {
    this.deadline = Date.now() + (input.timeoutMs ?? 4000);
  }

  async collect(): Promise<DiagnoseResult> {
    const kind = normalizeWorkloadKind(this.input.resourceType ?? 'pod');
    const namespace = this.input.namespace ?? this.client.getCurrentNamespace() ?? 'default';
    const requested: ResourceRef = { kind, namespace, name: this.input.name };
    const object = await this.read('get target', requested, () => this.get(kind, requested), true);
    if (!object?.metadata?.uid) {
      // UID absence prevents trustworthy ownership traversal, but does not hide target state.
      this.truncate('Target has no UID; ownership and event correlation are incomplete.');
    }
    const target = resourceRef(kind, object, namespace);
    const root: CollectedWorkload = { kind, object, historical: false };
    this.workloads.push(root);
    await this.collectChildren(root, namespace);
    this.coverage.resourcesInspected = this.workloads.length;
    for (const workload of this.workloads) {
      this.addWorkloadEvidence(workload, namespace);
      this.findings.push(...diagnoseWorkload(workload, namespace));
      this.recordDependencies(workload, namespace);
    }
    await this.collectDependencies();
    await this.collectEvents(namespace);
    if (this.input.includeLogs !== false) await this.collectLogs(namespace);
    const findings = rankFindings(this.findings).map((finding) => ({
      ...finding,
      message: safeText(finding.message),
      nextChecks: finding.nextChecks.map((check) => safeText(check)),
    }));
    const degraded = findings.some((f) => !f.historical && f.severity !== 'info');
    const hasStatus = Boolean(object.status && Object.keys(object.status).length);
    const awaitingStatus = findings.some((f) => !f.historical && f.reason === 'StatusPending');
    const health = degraded
      ? 'degraded'
      : this.coverage.complete && hasStatus && !awaitingStatus
        ? 'healthy'
        : 'unknown';
    const count = findings.filter((f) => !f.historical && f.severity !== 'info').length;
    return {
      target,
      context: this.client.getCurrentContext(),
      observedAt: new Date().toISOString(),
      health,
      summary:
        health === 'degraded'
          ? `${kind} ${namespace}/${target.name}: ${count} current issue(s).`
          : health === 'healthy'
            ? `${kind} ${namespace}/${target.name}: no current failures found.`
            : `${kind} ${namespace}/${target.name}: no current failures confirmed; evidence is incomplete.`,
      findings,
      evidence: this.evidence,
      coverage: this.coverage,
    };
  }

  private truncate(reason: string): void {
    this.coverage.complete = false;
    if (!this.coverage.truncations.includes(reason)) this.coverage.truncations.push(reason);
  }
  private async read<T>(
    operation: string,
    resource: ResourceRef,
    fn: () => Promise<T>,
    required = false,
  ): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const remaining = this.deadline - Date.now();
      if (remaining <= 0) throw { diagnosticTimeout: true };
      // Promise.race observes the underlying read even if it settles after the deadline.
      return await Promise.race([
        Promise.resolve().then(fn),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject({ diagnosticTimeout: true }), remaining);
        }),
      ]);
    } catch (error: any) {
      const code = statusCode(error);
      const reason = error?.diagnosticTimeout
        ? 'timeout'
        : code === 403
          ? 'forbidden'
          : code === 404
            ? 'not_found'
            : 'unavailable';
      if (required)
        throw new Error(
          `Failed to ${operation}: ${resource.kind} ${resource.namespace}/${resource.name} (${reason}${code ? `, HTTP ${code}` : ''}).`,
        );
      this.coverage.complete = false;
      if (reason === 'timeout') this.coverage.timedOut = true;
      this.coverage.errors.push({
        operation,
        resource,
        reason,
        ...(code ? { statusCode: code } : {}),
      });
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  private async batch<T>(values: T[], fn: (value: T) => Promise<void>): Promise<void> {
    let cursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(4, values.length) }, async () => {
        while (cursor < values.length) {
          if (Date.now() >= this.deadline) {
            this.coverage.timedOut = true;
            this.truncate('Collection deadline reached; supplemental reads were skipped.');
            return;
          }
          const index = cursor++;
          await fn(values[index]);
        }
      }),
    );
  }
  private get(kind: string, ref: ResourceRef): Promise<any> {
    const args = { namespace: ref.namespace, name: ref.name };
    switch (kind) {
      case 'Pod':
        return this.client.core.readNamespacedPod(args);
      case 'Deployment':
        return this.client.apps.readNamespacedDeployment(args);
      case 'StatefulSet':
        return this.client.apps.readNamespacedStatefulSet(args);
      case 'DaemonSet':
        return this.client.apps.readNamespacedDaemonSet(args);
      case 'ReplicaSet':
        return this.client.apps.readNamespacedReplicaSet(args);
      case 'Job':
        return this.client.batch.readNamespacedJob(args);
      case 'CronJob':
        return this.client.batch.readNamespacedCronJob(args);
      case 'ConfigMap':
        return this.client.core.readNamespacedConfigMap(args);
      case 'Secret':
        return this.client.core.readNamespacedSecret(args);
      case 'PersistentVolumeClaim':
        return this.client.core.readNamespacedPersistentVolumeClaim(args);
      case 'Service':
        return this.client.core.readNamespacedService(args);
      default:
        throw new Error(`Unsupported resource kind: ${kind}`);
    }
  }
  private list(
    kind: WorkloadKind,
    namespace: string,
    labelSelector: string | undefined,
    continuation?: string,
  ): Promise<any> {
    const args = {
      namespace,
      labelSelector,
      limit: 50,
      ...(continuation ? { _continue: continuation } : {}),
    };
    switch (kind) {
      case 'ReplicaSet':
        return this.client.apps.listNamespacedReplicaSet(args);
      case 'Job':
        return this.client.batch.listNamespacedJob(args);
      case 'Pod':
        return this.client.core.listNamespacedPod(args);
      default:
        throw new Error(`Unsupported child kind: ${kind}`);
    }
  }
  private async ownedChildren(
    parent: CollectedWorkload,
    kind: WorkloadKind,
    namespace: string,
  ): Promise<any[]> {
    if (!parent.object.metadata?.uid) return [];
    const ref = resourceRef(parent.kind, parent.object, namespace);
    const labelSelector =
      parent.kind === 'CronJob' ? undefined : selectorToString(parent.object.spec?.selector);
    const children: any[] = [];
    let continuation: string | undefined;
    let scanned = 0;
    do {
      const page = await this.read(`list owned ${kind}s`, ref, () =>
        this.list(kind, namespace, labelSelector, continuation),
      );
      if (!page) break;
      const items = page.items ?? [];
      scanned += items.length;
      children.push(...items.filter((item: any) => ownedBy(item, parent.object)));
      continuation = page.metadata?._continue ?? page.metadata?.continue;
      if (scanned >= MAX_LIST_SCAN || children.length >= MAX_RELATED) {
        if (continuation || children.length > MAX_RELATED)
          this.truncate(`${kind} ownership scan was truncated.`);
        break;
      }
    } while (continuation && Date.now() < this.deadline);
    if (continuation) this.truncate(`${kind} list has unvisited pages.`);
    return children;
  }
  private addRelated(workload: CollectedWorkload): boolean {
    if (this.workloads.length - 1 >= MAX_RELATED) {
      this.truncate('Related workload/Pod limit reached (50).');
      return false;
    }
    this.workloads.push(workload);
    return true;
  }
  private async collectChildren(parent: CollectedWorkload, namespace: string): Promise<void> {
    if (parent.kind === 'Pod') return;
    const childKind =
      parent.kind === 'Deployment' ? 'ReplicaSet' : parent.kind === 'CronJob' ? 'Job' : 'Pod';
    const children = await this.ownedChildren(parent, childKind, namespace);
    let selected = children;
    let latestJob: any;
    if (parent.kind === 'CronJob') {
      latestJob = [...children].sort(
        (a, b) =>
          Date.parse(String(b.metadata?.creationTimestamp ?? 0)) -
          Date.parse(String(a.metadata?.creationTimestamp ?? 0)),
      )[0];
      const finished = children
        .filter(isFinishedJob)
        .sort(
          (a, b) =>
            Date.parse(String(b.metadata?.creationTimestamp ?? 0)) -
            Date.parse(String(a.metadata?.creationTimestamp ?? 0)),
        );
      selected = [...children.filter((job) => !isFinishedJob(job)), ...finished.slice(0, 3)];
    }
    const retained: CollectedWorkload[] = [];
    for (const object of selected.sort((a, b) =>
      String(a.metadata?.name).localeCompare(String(b.metadata?.name)),
    )) {
      const historical =
        parent.historical ||
        (parent.kind === 'CronJob' &&
          (object !== latestJob ||
            terminalCondition(object, 'Complete') ||
            Boolean(parent.object.spec?.suspend))) ||
        (parent.kind === 'Job' &&
          (terminalCondition(parent.object, 'Complete') ||
            Boolean(parent.object.spec?.suspend) ||
            (object.status?.phase === 'Failed' &&
              !terminalCondition(parent.object, 'Failed') &&
              !terminalCondition(parent.object, 'FailureTarget'))));
      const child: CollectedWorkload = { kind: childKind, object, historical };
      if (this.addRelated(child)) retained.push(child);
      else break;
    }
    if (childKind !== 'Pod')
      await this.batch(retained, async (child) => {
        // Child lists use the same four-worker pool; no nested batch at this depth.
        await this.collectChildren(child, namespace);
      });
  }
  private addWorkloadEvidence(workload: CollectedWorkload, namespace: string): void {
    const ref = resourceRef(workload.kind, workload.object, namespace);
    const status = workload.object.status ?? {};
    const details: Record<string, unknown> = {
      historical: workload.historical,
      generation: workload.object.metadata?.generation,
    };
    if (workload.object.spec?.replicas !== undefined)
      details.desiredReplicas = workload.object.spec.replicas;
    if (workload.object.spec?.suspend !== undefined)
      details.suspended = workload.object.spec.suspend;
    if (workload.kind === 'StatefulSet')
      details.updatePartition = workload.object.spec?.updateStrategy?.rollingUpdate?.partition ?? 0;
    for (const key of [
      'phase',
      'replicas',
      'readyReplicas',
      'availableReplicas',
      'updatedReplicas',
      'desiredNumberScheduled',
      'numberReady',
      'updatedNumberScheduled',
      'active',
      'succeeded',
      'failed',
      'observedGeneration',
    ]) {
      if (status[key] !== undefined) details[key] = status[key];
    }
    details.conditions = (status.conditions ?? []).map((c: any) => ({
      type: c.type,
      status: c.status,
      reason: c.reason,
      message: safeText(c.message),
      lastTransitionTime: c.lastTransitionTime,
    }));
    if (workload.kind === 'Pod') {
      details.nodeName = workload.object.spec?.nodeName;
      const specs = [
        ...(workload.object.spec?.initContainers ?? []),
        ...(workload.object.spec?.containers ?? []),
      ];
      details.containers = containerStatuses(workload.object).map((cs) => ({
        image: specs.find((c: any) => c.name === cs.name)?.image,
        resources: specs.find((c: any) => c.name === cs.name)?.resources,
        name: cs.name,
        ready: cs.ready,
        restartCount: cs.restartCount,
        waitingReason: cs.state?.waiting?.reason,
        terminated: this.termination(cs.state?.terminated),
        previousTermination: this.termination(cs.lastState?.terminated),
      }));
    }
    this.evidence.push({ id: resourceId(ref), type: 'resource', resource: ref, details });
  }
  private termination(term: any): Record<string, unknown> | undefined {
    return term
      ? {
          reason: term.reason,
          exitCode: term.exitCode,
          startedAt: term.startedAt,
          finishedAt: term.finishedAt,
        }
      : undefined;
  }
  private recordDependencies(workload: CollectedWorkload, namespace: string): void {
    const source = resourceRef(workload.kind, workload.object, namespace);
    const object = workload.object;
    const spec =
      workload.kind === 'Pod'
        ? object.spec
        : workload.kind === 'CronJob'
          ? object.spec?.jobTemplate?.spec?.template?.spec
          : object.spec?.template?.spec;
    const historical =
      workload.historical ||
      Boolean(object.metadata?.deletionTimestamp) ||
      (workload.kind === 'Pod' && object.status?.phase === 'Succeeded') ||
      Boolean(object.spec?.suspend) ||
      (workload.kind === 'Job' && terminalCondition(object, 'Complete')) ||
      (['Deployment', 'StatefulSet', 'ReplicaSet'].includes(workload.kind) &&
        object.spec?.replicas === 0);
    const add = (kind: string, name?: string, optional = false, key?: string) => {
      if (!name) return;
      const ref = { kind, name, namespace };
      const id = resourceId(ref);
      if (!this.dependencies.has(id) && this.dependencies.size >= MAX_DEPENDENCIES) {
        this.truncate('Dependency read limit reached (100).');
        return;
      }
      const uses = this.dependencies.get(id) ?? [];
      if (
        !uses.some(
          (use) =>
            resourceId(use.source) === resourceId(source) &&
            use.key === key &&
            use.optional === optional,
        )
      ) {
        uses.push({ ref, source, optional, key, historical });
      }
      this.dependencies.set(id, uses);
    };
    const config = (value: any, kind: string, keyed = false) => {
      if (value) add(kind, value.name, Boolean(value.optional), keyed ? value.key : undefined);
    };
    for (const c of [...(spec?.initContainers ?? []), ...(spec?.containers ?? [])]) {
      for (const env of c.env ?? []) {
        config(env.valueFrom?.configMapKeyRef, 'ConfigMap', true);
        config(env.valueFrom?.secretKeyRef, 'Secret', true);
      }
      for (const env of c.envFrom ?? []) {
        config(env.configMapRef, 'ConfigMap');
        config(env.secretRef, 'Secret');
      }
    }
    const volumeConfig = (value: any, kind: string, name: string) => {
      if (!value) return;
      if (value.items?.length)
        for (const item of value.items) add(kind, value[name], Boolean(value.optional), item.key);
      else add(kind, value[name], Boolean(value.optional));
    };
    for (const volume of spec?.volumes ?? []) {
      volumeConfig(volume.configMap, 'ConfigMap', 'name');
      volumeConfig(volume.secret, 'Secret', 'secretName');
      add('PersistentVolumeClaim', volume.persistentVolumeClaim?.claimName);
      for (const projection of volume.projected?.sources ?? []) {
        volumeConfig(projection.configMap, 'ConfigMap', 'name');
        volumeConfig(projection.secret, 'Secret', 'name');
      }
    }
    for (const secret of spec?.imagePullSecrets ?? []) add('Secret', secret.name);
    if (workload.kind === 'StatefulSet') add('Service', object.spec?.serviceName);
  }
  private async collectDependencies(): Promise<void> {
    await this.batch([...this.dependencies.entries()], async ([id, uses]) => {
      const ref = uses[0].ref;
      const object = await this.read('get dependency', ref, () => this.get(ref.kind, ref));
      // Parallel reads may append other errors; match this exact operation and resource.
      const missing =
        !object &&
        this.coverage.errors.some(
          (error) =>
            error.operation === 'get dependency' &&
            resourceId(error.resource) === id &&
            error.reason === 'not_found',
        );
      if (!object && !missing) return;
      const keys = new Set([
        ...Object.keys(object?.data ?? {}),
        ...Object.keys(object?.binaryData ?? {}),
      ]);
      const keyPresence = Object.fromEntries(
        uses.filter((use) => use.key !== undefined).map((use) => [use.key!, keys.has(use.key!)]),
      );
      this.evidence.push({
        id: `dependency:${id}`,
        type: 'dependency',
        resource: ref,
        details: {
          exists: !missing,
          keyPresence,
          ...(ref.kind === 'PersistentVolumeClaim' && object
            ? { phase: object.status?.phase }
            : {}),
        },
      });
      // Missing optional references are expected; required absences remain coverage errors.
      if (missing && uses.every((use) => use.optional)) {
        this.coverage.errors = this.coverage.errors.filter(
          (error) =>
            !(
              error.operation === 'get dependency' &&
              resourceId(error.resource) === id &&
              error.reason === 'not_found'
            ),
        );
      }
      for (const use of uses) {
        const keyMissing = !missing && use.key !== undefined && !keys.has(use.key);
        const pvcUnbound =
          ref.kind === 'PersistentVolumeClaim' && object && object.status?.phase !== 'Bound';
        if ((!missing && !keyMissing && !pvcUnbound) || (use.optional && (missing || keyMissing)))
          continue;
        const reason = missing
          ? 'MissingDependency'
          : keyMissing
            ? 'MissingDependencyKey'
            : 'UnboundPVC';
        this.findings.push({
          reason,
          severity: use.historical ? 'info' : 'warning',
          resource: use.source,
          message: missing
            ? `Required ${ref.kind} ${ref.name} does not exist.`
            : keyMissing
              ? `Required key ${use.key} is missing from ${ref.kind} ${ref.name}.`
              : `PVC ${ref.name} is ${object.status?.phase ?? 'not bound'}.`,
          historical: use.historical,
          possibleCause: use.historical
            ? undefined
            : pvcUnbound
              ? 'Volume binding may be blocking scheduling or startup.'
              : ref.kind === 'Service'
                ? 'The missing governing Service may prevent expected StatefulSet network identity.'
                : 'This required reference may prevent container initialization.',
          evidenceRefs: [resourceId(use.source), `dependency:${id}`],
          nextChecks: [
            pvcUnbound
              ? 'Inspect PVC events, StorageClass, and volume provisioning.'
              : 'Verify the referenced resource and required keys in this namespace.',
          ],
        });
      }
    });
    this.coverage.complete = !this.coverage.errors.length && !this.coverage.truncations.length;
  }
  private async collectEvents(namespace: string): Promise<void> {
    const events: Array<{ object: any; workload: CollectedWorkload }> = [];
    await this.batch(this.workloads, async (workload) => {
      const ref = resourceRef(workload.kind, workload.object, namespace);
      if (!ref.uid) {
        this.truncate('Resource without UID; event correlation skipped.');
        return;
      }
      const page = await this.read('list events', ref, () =>
        this.client.core.listNamespacedEvent({
          namespace,
          fieldSelector: `involvedObject.uid=${ref.uid}`,
          limit: MAX_EVENTS,
        }),
      );
      if (!page) return;
      if (page.metadata?._continue)
        this.truncate(`Event list for ${resourceId(ref)} has unvisited pages.`);
      for (const event of page.items ?? []) {
        if (event.involvedObject?.uid === ref.uid) events.push({ object: event, workload });
      }
    });
    events.sort((a, b) =>
      String(eventTimestamp(b.object) ?? '').localeCompare(String(eventTimestamp(a.object) ?? '')),
    );
    if (events.length > MAX_EVENTS) this.truncate('Returned event limit reached (50).');
    for (const { object: event, workload } of events.slice(0, MAX_EVENTS)) {
      const ref = resourceRef(workload.kind, workload.object, namespace);
      const timestamp = eventTimestamp(event);
      const id = `event:${event.metadata?.uid ?? `${resourceId(ref)}:${this.evidence.length}`}`;
      const historical =
        workload.historical ||
        terminalCondition(workload.object, 'Complete') ||
        workload.object.status?.phase === 'Succeeded' ||
        this.recoveredBefore(workload, timestamp);
      this.evidence.push({
        id,
        type: 'event',
        resource: ref,
        details: {
          timestamp,
          type: event.type,
          reason: event.reason,
          message: safeText(event.message),
          count: event.series?.count ?? event.count ?? 1,
          historical,
        },
      });
      const finding = diagnoseWarningEvent(event, ref, id, historical);
      if (finding) this.findings.push(finding);
    }
  }
  private recoveredBefore(workload: CollectedWorkload, timestamp?: string): boolean {
    if (workload.kind !== 'Pod' || !timestamp) return false;
    const statuses = containerStatuses(workload.object);
    if (
      !statuses.length ||
      statuses.some((cs) => !cs.ready && cs.state?.terminated?.exitCode !== 0)
    )
      return false;
    const ready = (workload.object.status?.conditions ?? []).find(
      (c: any) => c.type === 'Ready' && c.status === 'True',
    );
    return Boolean(
      ready?.lastTransitionTime &&
        Date.parse(String(ready.lastTransitionTime)) > Date.parse(timestamp),
    );
  }
  private async collectLogs(namespace: string): Promise<void> {
    const reads: Array<{ ref: ResourceRef; container: string; previous: boolean }> = [];
    for (const workload of this.workloads) {
      if (workload.kind !== 'Pod' || workload.historical) continue;
      const ref = resourceRef('Pod', workload.object, namespace);
      for (const cs of containerStatuses(workload.object)) {
        if (!failingContainer(workload.object, cs)) continue;
        reads.push({ ref, container: cs.name, previous: false });
        if (cs.restartCount > 0 && cs.lastState?.terminated)
          reads.push({ ref, container: cs.name, previous: true });
      }
    }
    if (reads.length > MAX_LOGS) this.truncate('Log read limit reached (8).');
    await this.batch(reads.slice(0, MAX_LOGS), async ({ ref, container, previous }) => {
      const log = await this.read(previous ? 'get previous logs' : 'get logs', ref, () =>
        this.client.core.readNamespacedPodLog({
          namespace,
          name: ref.name,
          container,
          previous,
          follow: false,
          timestamps: true,
          tailLines: 50,
          limitBytes: 8192,
        }),
      );
      if (log === undefined) return;
      const raw = String(log);
      const id = `log:${resourceId(ref)}:${container}:${previous ? 'previous' : 'current'}`;
      const lines = raw.split('\n');
      if (lines[lines.length - 1] === '') lines.pop();
      const limited = Buffer.byteLength(raw) >= 8192 || lines.length > 50;
      if (limited) this.truncate(`Log tail for ${ref.name}/${container} is truncated.`);
      this.evidence.push({
        id,
        type: 'log',
        resource: ref,
        details: {
          container,
          previous,
          text: safeText(lines.slice(-50).join('\n'), 8192),
          tailLines: 50,
          limitBytes: 8192,
          truncated: limited,
        },
      });
      for (const finding of this.findings) {
        if (resourceId(finding.resource) === resourceId(ref) && finding.container === container)
          finding.evidenceRefs.push(id);
      }
    });
  }
}
