import { KubernetesClient, type KubernetesClientConfig } from '../kubernetes/KubernetesClient.js';
import { parseContextPolicy } from '../kubernetes/KubeContexts.js';

export type OptionalToolMode = 'auto' | 'on' | 'off';

export interface OptionalCapabilities {
  argo: boolean;
  argoWorkflows: boolean;
  argoCronWorkflows: boolean;
  argocd: boolean;
}

interface CacheEntry {
  expiresAt: number;
  resources: Set<string>;
}

const DISCOVERY_TTL_MS = 60_000;
const EXTRA_CONTEXT_PROBE_TIMEOUT_MS = 5_000;
const cache = new Map<string, CacheEntry>();

/**
 * Detect optional Argo APIs in the default context and in every exact context name listed in
 * MCP_KUBE_CONTEXTS. Tools are registered when any of those contexts serves the API.
 */
export async function detectOptionalCapabilities(
  config: KubernetesClientConfig = {},
  now = Date.now(),
): Promise<OptionalCapabilities> {
  const argoMode = resolveMode('MCP_ARGO_TOOLS', 'MCP_DISABLE_ARGO_PLUGIN');
  const argocdMode = resolveMode('MCP_ARGOCD_TOOLS', 'MCP_DISABLE_ARGOCD_PLUGIN');
  const remoteArgoCD = hasRemoteArgoCDConfig();
  const needsDiscovery = argoMode === 'auto' || (argocdMode === 'auto' && !remoteArgoCD);

  const resources = new Set<string>();
  if (needsDiscovery) {
    const defaultContext = defaultContextName(config);
    const extraContexts = (parseContextPolicy()?.explicit ?? []).filter(
      (context) => context !== defaultContext,
    );
    const discovered = await Promise.all([
      discoverResources(config, defaultContext, now),
      ...extraContexts.map((context) =>
        withTimeout(
          discoverResources({ ...config, context }, context, now),
          EXTRA_CONTEXT_PROBE_TIMEOUT_MS,
        ),
      ),
    ]);
    for (const set of discovered) for (const resource of set) resources.add(resource);
  }

  const argoWorkflows = argoMode === 'on' || (argoMode === 'auto' && resources.has('workflows'));
  const argoCronWorkflows =
    argoMode === 'on' || (argoMode === 'auto' && resources.has('cronworkflows'));
  const argocd =
    argocdMode === 'on' ||
    (argocdMode === 'auto' && (resources.has('applications') || remoteArgoCD));
  return {
    argo: argoWorkflows || argoCronWorkflows,
    argoWorkflows,
    argoCronWorkflows,
    argocd,
  };
}

export function clearOptionalCapabilityCache(): void {
  cache.clear();
}

function defaultContextName(config: KubernetesClientConfig): string {
  try {
    return new KubernetesClient(config).getCurrentContext() || 'current';
  } catch {
    return config.context ?? 'current';
  }
}

async function discoverResources(
  config: KubernetesClientConfig,
  contextKey: string,
  now: number,
): Promise<Set<string>> {
  const cached = cache.get(contextKey);
  if (cached && cached.expiresAt > now) return cached.resources;

  let resources = new Set<string>();
  try {
    const client = new KubernetesClient(config);
    const discovery = await client.getRaw<any>('/apis/argoproj.io/v1alpha1');
    const items = discovery?.resources ?? discovery?.body?.resources ?? [];
    resources = new Set(
      Array.isArray(items)
        ? items.map((resource: any) => String(resource?.name ?? '')).filter(Boolean)
        : [],
    );
  } catch {
    resources = new Set();
  }
  cache.set(contextKey, { resources, expiresAt: now + DISCOVERY_TTL_MS });
  return resources;
}

async function withTimeout(promise: Promise<Set<string>>, timeoutMs: number) {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<Set<string>>((resolve) => {
    timer = setTimeout(() => resolve(new Set()), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function resolveMode(primaryName: string, legacyDisableName: string): OptionalToolMode {
  const primary = process.env[primaryName]?.trim().toLowerCase();
  if (primary === 'auto' || primary === 'on' || primary === 'off') return primary;
  if (primary) throw new Error(`${primaryName} must be one of: auto, on, off`);
  const legacy = process.env[legacyDisableName];
  if (legacy === 'true' || legacy === '1') return 'off';
  return 'auto';
}

function hasRemoteArgoCDConfig(): boolean {
  return Boolean(process.env.ARGOCD_SERVER?.trim() && process.env.ARGOCD_AUTH_TOKEN?.trim());
}
