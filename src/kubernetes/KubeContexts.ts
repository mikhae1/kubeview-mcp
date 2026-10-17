import { AsyncLocalStorage } from 'node:async_hooks';
import type { Tool } from '@modelcontextprotocol/server';

/** Raised when a requested context is unknown or excluded by MCP_KUBE_CONTEXTS. */
export class KubeContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KubeContextError';
  }
}

/**
 * Context policy parsed from MCP_KUBE_CONTEXTS: comma-separated entries that are
 * either context name patterns (`*` wildcards) or `alias=context` pairs.
 * An unset policy allows every kubeconfig context and defines no aliases.
 */
export interface KubeContextPolicy {
  patterns: RegExp[];
  aliases: Map<string, string>;
  /** Exact context names named by the policy (no wildcards), including alias targets. */
  explicit: string[];
}

export interface KubeContextInfo {
  name: string;
  aliases: string[];
  cluster?: string;
  namespace: string;
  isDefault: boolean;
}

export interface KubeContextListing {
  defaultContext?: string;
  contexts: KubeContextInfo[];
}

interface KubeConfigContext {
  name: string;
  cluster?: string;
  namespace?: string;
}

export function parseContextPolicy(
  raw: string | undefined = process.env.MCP_KUBE_CONTEXTS,
): KubeContextPolicy | undefined {
  const entries = (raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) return undefined;

  const policy: KubeContextPolicy = { patterns: [], aliases: new Map(), explicit: [] };
  for (const entry of entries) {
    const separator = entry.indexOf('=');
    if (separator > 0) {
      const alias = entry.slice(0, separator).trim();
      const target = entry.slice(separator + 1).trim();
      if (!alias || !target || target.includes('*')) {
        throw new Error(`Invalid MCP_KUBE_CONTEXTS alias entry: '${entry}'`);
      }
      policy.aliases.set(alias, target);
      policy.explicit.push(target);
      continue;
    }
    policy.patterns.push(globToRegExp(entry));
    if (!entry.includes('*')) policy.explicit.push(entry);
  }
  policy.explicit = Array.from(new Set(policy.explicit));
  return policy;
}

export function resolveAlias(name: string, policy = parseContextPolicy()): string {
  return policy?.aliases.get(name) ?? name;
}

/**
 * Resolve a requested context (name or alias) to a kubeconfig context name.
 * Falls back to `defaultContext` when nothing is requested. The pinned context
 * (MCP_KUBE_CONTEXT) is always allowed, even when the policy omits it.
 */
export function resolveContextName(
  requested: string | undefined,
  options: {
    available: string[];
    defaultContext?: string;
    pinnedContext?: string;
    policy?: KubeContextPolicy;
  },
): string {
  const { available, defaultContext, pinnedContext, policy } = options;
  const wanted = requested?.trim() || defaultContext;
  if (!wanted) {
    throw new KubeContextError(
      'No Kubernetes context selected: kubeconfig has no current-context. Pass `context` or set MCP_KUBE_CONTEXT.',
    );
  }

  const name = resolveAlias(wanted, policy);
  const allowedNames = allowedContexts(available, policy, pinnedContext);
  if (!available.includes(name)) {
    throw new KubeContextError(
      `Kubernetes context '${wanted}' was not found in kubeconfig. Available: ${describeChoices(allowedNames, policy)}`,
    );
  }
  if (!allowedNames.includes(name)) {
    throw new KubeContextError(
      `Kubernetes context '${wanted}' is not allowed by MCP_KUBE_CONTEXTS. Available: ${describeChoices(allowedNames, policy)}`,
    );
  }
  return name;
}

export function listContexts(
  contexts: KubeConfigContext[],
  options: { defaultContext?: string; pinnedContext?: string; policy?: KubeContextPolicy },
): KubeContextListing {
  const { defaultContext, pinnedContext, policy } = options;
  const allowed = new Set(
    allowedContexts(
      contexts.map((context) => context.name),
      policy,
      pinnedContext,
    ),
  );
  const aliasesByTarget = new Map<string, string[]>();
  for (const [alias, target] of policy?.aliases ?? []) {
    aliasesByTarget.set(target, [...(aliasesByTarget.get(target) ?? []), alias]);
  }
  return {
    defaultContext,
    contexts: contexts
      .filter((context) => allowed.has(context.name))
      .map((context) => ({
        name: context.name,
        aliases: aliasesByTarget.get(context.name) ?? [],
        cluster: context.cluster,
        namespace: context.namespace || 'default',
        isDefault: context.name === defaultContext,
      })),
  };
}

function allowedContexts(
  available: string[],
  policy: KubeContextPolicy | undefined,
  pinnedContext: string | undefined,
): string[] {
  if (!policy) return available;
  const aliasTargets = new Set(policy.aliases.values());
  return available.filter(
    (name) =>
      name === pinnedContext ||
      aliasTargets.has(name) ||
      policy.patterns.some((pattern) => pattern.test(name)),
  );
}

function describeChoices(names: string[], policy: KubeContextPolicy | undefined): string {
  const choices = [...(policy?.aliases.keys() ?? []), ...names];
  if (choices.length === 0) return '(none)';
  const shown = choices.slice(0, 20).join(', ');
  return choices.length > 20 ? `${shown}, ... (${choices.length - 20} more)` : shown;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

export const CONTEXT_PARAMETER_SCHEMA = {
  type: 'string',
  minLength: 1,
  description:
    'Kubernetes context name or alias (see kube_contexts). Defaults to MCP_KUBE_CONTEXT, then the kubeconfig current-context.',
} as const;

/** Add the optional `context` argument to a tool's input schema. */
export function withContextParameter(tool: Tool): Tool {
  const schema = tool.inputSchema as Tool['inputSchema'] & { properties?: Record<string, unknown> };
  if (schema.properties?.context) return tool;
  return {
    ...tool,
    inputSchema: {
      ...schema,
      properties: { ...(schema.properties ?? {}), context: CONTEXT_PARAMETER_SCHEMA },
    },
  };
}

/** Split the `context` argument from the arguments forwarded to a tool. */
export function splitContextArgument(params: unknown): {
  context?: string;
  args: Record<string, unknown>;
} {
  if (!params || typeof params !== 'object') return { args: {} };
  const { context, ...args } = params as Record<string, unknown>;
  return { context: typeof context === 'string' && context ? context : undefined, args };
}

const activeContext = new AsyncLocalStorage<string | undefined>();

/** Run `fn` with a resolved context visible to CLI fallbacks (helm, argo, argocd). */
export function runInKubeContext<T>(context: string | undefined, fn: () => T): T {
  return activeContext.run(context, fn);
}

export function getActiveKubeContext(): string | undefined {
  return activeContext.getStore();
}
