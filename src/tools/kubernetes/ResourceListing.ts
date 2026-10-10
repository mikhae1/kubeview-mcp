import type { KubernetesClient } from '../../kubernetes/KubernetesClient.js';
import { ConfigMapOperations } from '../../kubernetes/resources/ConfigMapOperations.js';
import { maskObjectDeep, isSensitiveMaskEnabled } from '../../utils/SensitiveData.js';

export interface ApiResource {
  group: string;
  version: string;
  plural: string;
  namespaced: boolean;
  kind: string;
}

export const listingSchema = {
  view: {
    type: 'string',
    enum: ['full', 'summary'],
    description:
      'Opt into a paged resource list. Summary omits full specs, annotations and managedFields. Defaults to 100 items per page.',
  },
  limit: {
    type: 'integer',
    minimum: 1,
    maximum: 1000,
    description: 'Maximum API objects per page (1–1000). Enables paged output; default 100.',
  },
  continue: {
    type: 'string',
    minLength: 1,
    description:
      'Opaque continuation token from metadata.continue. Keep resource, namespace and selectors unchanged.',
  },
};

export function pagedListingRequested(params: any): boolean {
  return (
    params?.view !== undefined || params?.limit !== undefined || params?.continue !== undefined
  );
}

export function validateListing(params: any): void {
  if (params.view !== undefined && !['full', 'summary'].includes(params.view))
    throw new Error('view must be full or summary');
  if (
    params.limit !== undefined &&
    (!Number.isInteger(params.limit) || params.limit < 1 || params.limit > 1000)
  )
    throw new Error('limit must be an integer between 1 and 1000');
  if (
    params.continue !== undefined &&
    (typeof params.continue !== 'string' || !params.continue.trim())
  )
    throw new Error('continue must be a non-empty token');
}

/** Fixed built-ins for kube_list; kube_get also resolves arbitrary API resources. */
export const BUILTIN_RESOURCES: Record<string, ApiResource> = {};
for (const [group, version, namespaced, resources] of [
  [
    '',
    'v1',
    true,
    'Pod Service ConfigMap Secret PersistentVolumeClaim Endpoints ResourceQuota LimitRange',
  ],
  ['', 'v1', false, 'Node Namespace PersistentVolume'],
  ['apps', 'v1', true, 'Deployment ReplicaSet StatefulSet DaemonSet'],
  ['batch', 'v1', true, 'Job CronJob'],
  ['rbac.authorization.k8s.io', 'v1', true, 'Role RoleBinding'],
  ['rbac.authorization.k8s.io', 'v1', false, 'ClusterRole ClusterRoleBinding'],
  ['autoscaling', 'v2', true, 'HorizontalPodAutoscaler'],
  ['policy', 'v1', true, 'PodDisruptionBudget'],
  ['discovery.k8s.io', 'v1', true, 'EndpointSlice'],
] as const) {
  for (const kind of resources.split(' ')) {
    const key = kind.toLowerCase();
    BUILTIN_RESOURCES[key] = {
      group,
      version,
      namespaced,
      kind,
      plural: key === 'endpoints' ? key : `${key}s`,
    };
  }
}
BUILTIN_RESOURCES.hpa = BUILTIN_RESOURCES.horizontalpodautoscaler;
BUILTIN_RESOURCES.pdb = BUILTIN_RESOURCES.poddisruptionbudget;

function safeResource(object: any, desc: ApiResource, summary: boolean): any {
  const kind = object.kind ?? desc.kind;
  const apiVersion =
    object.apiVersion ?? (desc.group ? `${desc.group}/${desc.version}` : desc.version);
  const { name, namespace, uid, creationTimestamp } = object.metadata ?? {};
  const metadata = { name, namespace, uid, creationTimestamp };
  // Secret values never belong in discovery responses, even in full view.
  if (kind === 'Secret')
    return {
      apiVersion,
      kind,
      metadata,
      type: object.type,
      dataKeys: [
        ...new Set([...Object.keys(object.data ?? {}), ...Object.keys(object.stringData ?? {})]),
      ],
    };
  if (!summary) return isSensitiveMaskEnabled() ? maskObjectDeep(object) : object;
  const status = object.status ?? {};
  const containers = Array.isArray(status.containerStatuses) ? status.containerStatuses : [];
  return {
    apiVersion,
    kind,
    metadata,
    ...(status.phase ? { phase: status.phase } : {}),
    ...(containers.length
      ? {
          readyContainers: containers.filter((c: any) => c.ready).length,
          containers: containers.length,
          restarts: containers.reduce((n: number, c: any) => n + (c.restartCount ?? 0), 0),
        }
      : {}),
    ...(object.spec?.replicas !== undefined
      ? { desiredReplicas: object.spec.replicas, readyReplicas: status.readyReplicas ?? 0 }
      : {}),
    ...(Array.isArray(status.conditions)
      ? {
          conditions: status.conditions.map((c: any) => ({
            type: c.type,
            status: c.status,
            reason: c.reason,
          })),
        }
      : {}),
  };
}

export async function listResourcePage(
  client: KubernetesClient,
  desc: ApiResource,
  params: any,
  filter: (item: any) => boolean = () => true,
): Promise<any> {
  validateListing(params);
  const base = desc.group ? `/apis/${desc.group}/${desc.version}` : `/api/${desc.version}`;
  const namespace =
    desc.namespaced && params.namespace
      ? `/namespaces/${encodeURIComponent(params.namespace)}`
      : '';
  const query = new URLSearchParams({ limit: String(params.limit ?? 100) });
  if (params.continue !== undefined) query.set('continue', params.continue);
  if (params.labelSelector) query.set('labelSelector', params.labelSelector);
  if (params.fieldSelector) query.set('fieldSelector', params.fieldSelector);
  const page = await client.getRaw<any>(`${base}${namespace}/${desc.plural}?${query}`);
  if (!Array.isArray(page?.items)) throw new Error('Kubernetes API did not return a resource list');
  const continuation = page.metadata?.continue ?? page.metadata?._continue ?? '';
  const configMaps =
    desc.kind === 'ConfigMap' &&
    params.view !== 'summary' &&
    (!params.skipSanitize || isSensitiveMaskEnabled())
      ? new ConfigMapOperations(client)
      : undefined;
  const items = page.items
    .filter(filter)
    .map((item: any) =>
      safeResource(
        configMaps ? configMaps.sanitizeConfigMapData(item) : item,
        desc,
        params.view === 'summary',
      ),
    );
  return {
    operation: 'list',
    resourceType: `${desc.group || 'core'}/${desc.version}/${desc.plural}`,
    kind: page.kind ?? `${desc.kind}List`,
    apiVersion: page.apiVersion ?? (desc.group ? `${desc.group}/${desc.version}` : desc.version),
    namespace: desc.namespaced ? (params.namespace ?? 'all') : undefined,
    view: params.view ?? 'full',
    metadata: {
      continue: continuation,
      resourceVersion: page.metadata?.resourceVersion,
      ...(page.metadata?.remainingItemCount === undefined
        ? {}
        : { remainingItemCount: page.metadata.remainingItemCount }),
      hasMore: Boolean(continuation),
      returnedCount: items.length,
    },
    items,
  };
}
