import { ReadCoverage, apiStatusCode } from '../../kubernetes/diagnostics/ReadCoverage.js';
import {
  listingSchema,
  listResourcePage,
  pagedListingRequested,
  validateListing,
} from './ResourceListing.js';
import {
  inspectPodBasics,
  inspectDeploymentBasics,
} from '../../kubernetes/diagnostics/ResourceChecks.js';
import { Tool } from '@modelcontextprotocol/server';
import { BaseTool, CommonSchemas } from './BaseTool.js';
import { KubernetesClient } from '../../kubernetes/KubernetesClient.js';
import { ConfigMapOperations } from '../../kubernetes/resources/ConfigMapOperations.js';
import { PodOperations } from '../../kubernetes/resources/PodOperations.js';
import { ServiceOperations } from '../../kubernetes/resources/ServiceOperations.js';
import { DeploymentOperations } from '../../kubernetes/resources/DeploymentOperations.js';
import { SecretOperations } from '../../kubernetes/resources/SecretOperations.js';
import { MetricOperations } from '../../kubernetes/resources/MetricOperations.js';

/**
 * Get details of a specific Kubernetes resource
 */
export class GetResourceTool implements BaseTool {
  tool: Tool = {
    name: 'kube_get',
    description:
      'Get a specific Kubernetes resource directly from the API (close to kubectl describe). Supports any resource (core, built-in, or CRD) via kind/plural or group/version/resource, and provides structured details with optional events and diagnostics. Also supports listing when no name is provided.',
    inputSchema: {
      type: 'object',
      properties: {
        ...listingSchema,
        labelSelector: CommonSchemas.labelSelector,
        fieldSelector: CommonSchemas.fieldSelector,
        resourceType: {
          type: 'string',
          description:
            'Resource identifier. Examples: pod|pods, service|services, deployment|deployments, configmap|configmaps, secret|secrets, node|nodes, hpa|horizontalpodautoscaler(s), apps/v1/deployments, networking.k8s.io/v1/ingresses, example.com/v1alpha1/widgets, deployments.apps, replicasets.apps/v1. Case-insensitive. Aliases: kind, resource.',
        },
        kind: {
          type: 'string',
          description: 'Alias for resourceType (kubectl-style kind, e.g. service, deployment)',
          optional: true,
        },
        resource: {
          type: 'string',
          description: 'Alias for resourceType (e.g. service, events)',
          optional: true,
        },
        name: CommonSchemas.name,
        namespace: {
          ...CommonSchemas.namespace,
          description: 'Kubernetes namespace',
        },
        skipSanitize: {
          type: 'boolean',
          description:
            'Skip sanitizing sensitive data in ConfigMap values (only applies to configmap type)',
          optional: true,
        },
        includeEvents: {
          type: 'boolean',
          description: 'Include recent events for the resource',
          optional: true,
        },
        includeDiagnostics: {
          type: 'boolean',
          description: 'Include problem findings and health assessment',
          optional: true,
        },
        eventsLimit: {
          type: 'number',
          description: 'Max number of recent events to include (default 50)',
          optional: true,
        },
        restartThreshold: {
          type: 'number',
          description: 'Container restart count threshold for warnings (default 5)',
          optional: true,
        },
      },
      anyOf: [{ required: ['resourceType'] }, { required: ['kind'] }, { required: ['resource'] }],
    },
  };

  async execute(params: any, client: KubernetesClient): Promise<any> {
    const tracker = new ReadCoverage();
    const observedClient = tracker.client(client);
    const input = this.resolveInputParams(params, observedClient);
    if (pagedListingRequested(params)) {
      validateListing(params);
      if (input.name)
        throw new Error('view, limit and continue apply only to listings without a name.');
      const descriptor = await this.resolveApiResource(observedClient, input.resourceType);
      const result = await listResourcePage(observedClient, descriptor, input);
      tracker.skip(
        'Paged lists omit events and diagnostics; request a named resource for details.',
      );
      return { ...result, coverage: tracker.coverage };
    }
    if (input.includeEvents === false)
      tracker.skip('Event collection disabled by includeEvents=false.');
    if (input.includeDiagnostics === false)
      tracker.skip('Diagnostics disabled by includeDiagnostics=false.');
    const result = await this.executeLegacy(params, observedClient, tracker);
    if (
      result?.diagnostics &&
      (!tracker.coverage.complete || input.includeDiagnostics === false) &&
      result.diagnostics.health === 'healthy'
    ) {
      result.diagnostics.health = 'unknown';
    }
    return { ...result, coverage: tracker.coverage };
  }

  private async executeLegacy(
    params: any,
    client: KubernetesClient,
    tracker: ReadCoverage,
  ): Promise<any> {
    try {
      const {
        resourceType,
        name,
        namespace = client?.getCurrentNamespace() || 'default',
        skipSanitize,
        includeEvents = true,
        includeDiagnostics = true,
        eventsLimit = 50,
        restartThreshold = 5,
      } = this.resolveInputParams(params, client);

      const nameProvided = typeof name === 'string' && name.length > 0;

      if (!nameProvided) {
        if (resourceType === 'event') {
          return await this.describeEvents(client, {
            namespace,
            includeDiagnostics,
            eventsLimit,
          });
        }
        // No name provided: list resources of the given type (plural or kind)
        return await this.listGenericResource(client, { resourceType, namespace });
      }

      switch (resourceType) {
        case 'pod':
          return await this.describePod(client, {
            name,
            namespace,
            includeEvents,
            includeDiagnostics,
            eventsLimit,
            restartThreshold,
          });
        case 'service':
          return await this.describeService(client, {
            name,
            namespace,
            includeEvents,
            includeDiagnostics,
            eventsLimit,
          });
        case 'deployment':
          return await this.describeDeployment(client, {
            name,
            namespace,
            includeEvents,
            includeDiagnostics,
            eventsLimit,
            restartThreshold,
          });
        case 'configmap':
          return await this.describeConfigMap(client, {
            tracker,
            name,
            namespace,
            skipSanitize,
            includeEvents,
            includeDiagnostics,
            eventsLimit,
          });
        case 'secret':
          return await this.describeSecret(client, {
            tracker,
            name,
            namespace,
            includeEvents,
            includeDiagnostics,
            eventsLimit,
          });
        case 'event':
          return await this.describeEvents(client, {
            namespace,
            name,
            includeDiagnostics,
            eventsLimit,
          });
        case 'role':
          return await this.describeRole(client, {
            name,
            namespace,
            includeEvents,
            includeDiagnostics,
            eventsLimit,
          });
        case 'clusterrole':
          return await this.describeClusterRole(client, {
            name,
            includeEvents,
            includeDiagnostics,
            eventsLimit,
          });
        case 'rolebinding':
          return await this.describeRoleBinding(client, {
            name,
            namespace,
            includeEvents,
            includeDiagnostics,
            eventsLimit,
          });
        case 'clusterrolebinding':
          return await this.describeClusterRoleBinding(client, {
            name,
            includeEvents,
            includeDiagnostics,
            eventsLimit,
          });
        default:
          return await this.describeGenericResource(client, {
            resourceType,
            name,
            namespace,
            includeEvents,
            includeDiagnostics,
            eventsLimit,
          });
      }
    } catch (error: any) {
      const errorMessage = error.response?.body?.message || error.message || 'Unknown error';
      throw new Error(`Failed to get resource details: ${errorMessage}`);
    }
  }

  // ---------- Helpers ----------
  private resolveInputParams(params: any, client: KubernetesClient) {
    const input = params || {};
    const rawType = input.resourceType ?? input.kind ?? input.resource;
    const resourceType =
      typeof rawType === 'string' && rawType.length > 0
        ? this.canonicalResourceType(rawType)
        : undefined;

    return {
      ...input,
      resourceType,
      name: input.name,
      namespace: input.namespace ?? (client?.getCurrentNamespace() || 'default'),
      skipSanitize: input.skipSanitize,
      includeEvents: input.includeEvents ?? true,
      includeDiagnostics: input.includeDiagnostics ?? true,
      eventsLimit: input.eventsLimit ?? 50,
      restartThreshold: input.restartThreshold ?? 5,
    };
  }

  private canonicalResourceType(input: string): string {
    const value = input.trim().toLowerCase();
    const aliases: Record<string, string> = {
      pods: 'pod',
      po: 'pod',
      services: 'service',
      svc: 'service',
      deployments: 'deployment',
      deploy: 'deployment',
      configmaps: 'configmap',
      cm: 'configmap',
      secrets: 'secret',
      events: 'event',
      roles: 'role',
      clusterroles: 'clusterrole',
      rolebindings: 'rolebinding',
      clusterrolebindings: 'clusterrolebinding',
    };
    return aliases[value] ?? value;
  }

  private parseCpuToCores(cpu?: string): number | undefined {
    if (!cpu) return undefined;
    const s = String(cpu);
    if (s.endsWith('n')) return parseFloat(s) / 1e9;
    if (s.endsWith('u')) return parseFloat(s) / 1e6;
    if (s.endsWith('m')) return parseFloat(s) / 1e3;
    const v = parseFloat(s);
    return Number.isFinite(v) ? v : undefined;
  }

  private parseMemoryToBytes(mem?: string): number | undefined {
    if (!mem) return undefined;
    const suffixes: Record<string, number> = {
      Ki: 1024,
      Mi: 1024 ** 2,
      Gi: 1024 ** 3,
      Ti: 1024 ** 4,
      Pi: 1024 ** 5,
      Ei: 1024 ** 6,
      K: 1000,
      M: 1000 ** 2,
      G: 1000 ** 3,
      T: 1000 ** 4,
      P: 1000 ** 5,
      E: 1000 ** 6,
    };
    const m = String(mem).match(/^(\d+\.?\d*|\.\d+)([KMGTPE]i?)?$/);
    if (!m) {
      const n = parseFloat(String(mem));
      return Number.isFinite(n) ? n : undefined;
    }
    const value = parseFloat(m[1]);
    const suf = m[2];
    return suf && suffixes[suf] ? value * suffixes[suf] : value;
  }

  private computeHealth(
    findings: Array<{ severity: 'info' | 'warning' | 'critical' }>,
  ): 'healthy' | 'degraded' | 'critical' {
    const hasCritical = findings.some((f) => f.severity === 'critical');
    if (hasCritical) return 'critical';
    const hasWarning = findings.some((f) => f.severity === 'warning');
    if (hasWarning) return 'degraded';
    return 'healthy';
  }

  private async fetchEvents(
    client: KubernetesClient,
    kind: string,
    name: string,
    namespace: string,
    limit = 50,
  ): Promise<any[]> {
    try {
      const fieldSelector = `involvedObject.name=${name},involvedObject.kind=${kind}`;
      const res = await client.core.listNamespacedEvent({ namespace, fieldSelector, limit });
      const items = (res.items || []) as any[];
      return items
        .sort((a: any, b: any) => {
          const ta = new Date(a.lastTimestamp || a.firstTimestamp || 0).getTime();
          const tb = new Date(b.lastTimestamp || b.firstTimestamp || 0).getTime();
          return tb - ta;
        })
        .map((e: any) => ({
          namespace: e.metadata?.namespace,
          timestamp: e.lastTimestamp || e.firstTimestamp,
          type: e.type,
          reason: e.reason,
          message: e.message,
          count: e.count,
          source: { component: e.source?.component, host: e.source?.host },
        }));
    } catch {
      return [];
    }
  }

  // ---------- Describers ----------
  private buildMeta(resource: any): any {
    return {
      name: resource?.metadata?.name,
      namespace: resource?.metadata?.namespace,
      uid: resource?.metadata?.uid,
      resourceVersion: resource?.metadata?.resourceVersion,
      generation: resource?.metadata?.generation,
      creationTimestamp: resource?.metadata?.creationTimestamp,
      labels: resource?.metadata?.labels || {},
      annotations: resource?.metadata?.annotations || {},
    };
  }

  private async describeEvents(
    client: KubernetesClient,
    args: {
      namespace: string;
      name?: string;
      includeDiagnostics: boolean;
      eventsLimit: number;
    },
  ): Promise<any> {
    const fieldSelectors: string[] = [];
    if (args.name) {
      fieldSelectors.push(`involvedObject.name=${args.name}`);
    }

    const result = await client.core.listNamespacedEvent({
      namespace: args.namespace,
      fieldSelector: fieldSelectors.length > 0 ? fieldSelectors.join(',') : undefined,
      limit: args.eventsLimit,
    });

    const items = ((result as any).items || [])
      .sort((a: any, b: any) => {
        const ta = new Date(a.lastTimestamp || a.firstTimestamp || 0).getTime();
        const tb = new Date(b.lastTimestamp || b.firstTimestamp || 0).getTime();
        return tb - ta;
      })
      .map((e: any) => ({
        namespace: e.metadata?.namespace,
        timestamp: e.lastTimestamp || e.firstTimestamp,
        type: e.type,
        reason: e.reason,
        message: e.message,
        count: e.count,
        involvedObject: e.involvedObject,
        source: { component: e.source?.component, host: e.source?.host },
      }));

    const findings: Array<{
      severity: 'info' | 'warning' | 'critical';
      reason: string;
      message: string;
    }> = [];

    if (args.includeDiagnostics) {
      const warnings = items.filter((e: any) => e.type === 'Warning').slice(0, 5);
      for (const e of warnings) {
        findings.push({
          severity: 'warning',
          reason: e.reason || 'WarningEvent',
          message: e.message || 'Warning event',
        });
      }
    }

    return {
      resourceType: 'event',
      namespace: args.namespace,
      total: items.length,
      items,
      diagnostics: { health: this.computeHealth(findings), findings },
    };
  }

  private async describeRole(
    client: KubernetesClient,
    args: {
      name: string;
      namespace: string;
      includeEvents: boolean;
      includeDiagnostics: boolean;
      eventsLimit: number;
    },
  ): Promise<any> {
    const role = await client.rbac.readNamespacedRole({
      name: args.name,
      namespace: args.namespace,
    });

    // Related: RoleBindings that reference this Role in the same namespace
    let boundBy: Array<{ name: string; namespace: string; subjects: any[] }> = [];
    try {
      const rbs = await client.rbac.listNamespacedRoleBinding({ namespace: args.namespace });
      const items = ((rbs as any)?.items || []) as any[];
      boundBy = items
        .filter((rb) => rb?.roleRef?.kind === 'Role' && rb?.roleRef?.name === args.name)
        .map((rb) => ({
          name: rb?.metadata?.name,
          namespace: rb?.metadata?.namespace,
          subjects: rb?.subjects || [],
        }));
    } catch {
      // ignore
    }

    const events = args.includeEvents
      ? await this.fetchEvents(client, 'Role', args.name, args.namespace, args.eventsLimit)
      : [];

    const findings: Array<{
      severity: 'info' | 'warning' | 'critical';
      reason: string;
      message: string;
    }> = [];
    if (args.includeDiagnostics) {
      const rules = (role as any)?.rules || [];
      const hasWildcardVerbs = rules.some((r: any) => (r.verbs || []).includes('*'));
      const hasWildcardResources = rules.some((r: any) => (r.resources || []).includes('*'));
      if (hasWildcardVerbs || hasWildcardResources) {
        findings.push({
          severity: 'warning',
          reason: 'BroadPermissions',
          message: 'Role uses wildcard verbs or resources',
        });
      }
    }

    const health = this.computeHealth(findings);
    return {
      resourceType: 'role',
      metadata: this.buildMeta(role),
      rules: (role as any)?.rules || [],
      related: { boundBy },
      events,
      diagnostics: { health, findings },
    };
  }

  private async listGenericResource(
    client: KubernetesClient,
    args: {
      resourceType: string;
      namespace?: string;
    },
  ): Promise<any> {
    const desc = await this.resolveApiResource(client, args.resourceType);
    const base = desc.group ? `/apis/${desc.group}/${desc.version}` : `/api/${desc.version}`;
    const namespacedPart = desc.namespaced ? `/namespaces/${args.namespace || 'default'}` : '';
    const listPath = `${base}${namespacedPart}/${desc.plural}`;
    const list = await client.getRaw<any>(listPath);
    const items = Array.isArray(list?.items) ? list.items : [];
    const formattedItems = items.map((it: any) => ({
      kind: it?.kind,
      apiVersion: it?.apiVersion,
      metadata: this.buildMeta(it),
      spec: it?.spec,
      status: it?.status,
    }));
    return {
      operation: 'list',
      resourceType: `${desc.group || 'core'}/${desc.version}/${desc.plural}`,
      kind: list?.kind || `${desc.kind}List`,
      apiVersion: list?.apiVersion || (desc.group ? `${desc.group}/${desc.version}` : desc.version),
      namespace: desc.namespaced ? args.namespace || 'default' : undefined,
      total: formattedItems.length,
      items: formattedItems,
    };
  }

  private async describeClusterRole(
    client: KubernetesClient,
    args: {
      name: string;
      includeEvents: boolean;
      includeDiagnostics: boolean;
      eventsLimit: number;
    },
  ): Promise<any> {
    const cr = await client.rbac.readClusterRole({ name: args.name });

    // Related: ClusterRoleBindings and RoleBindings that reference this ClusterRole
    let boundByCluster: Array<{ name: string; subjects: any[] }> = [];
    let boundByNamespaced: Array<{ name: string; namespace: string; subjects: any[] }> = [];
    try {
      const crbs = await client.rbac.listClusterRoleBinding({});
      boundByCluster = (((crbs as any)?.items || []) as any[])
        .filter((crb) => crb?.roleRef?.kind === 'ClusterRole' && crb?.roleRef?.name === args.name)
        .map((crb) => ({ name: crb?.metadata?.name, subjects: crb?.subjects || [] }));
    } catch {
      // ignore
    }
    try {
      const rbs = await client.rbac.listRoleBindingForAllNamespaces({});
      boundByNamespaced = (((rbs as any)?.items || []) as any[])
        .filter((rb) => rb?.roleRef?.kind === 'ClusterRole' && rb?.roleRef?.name === args.name)
        .map((rb) => ({
          name: rb?.metadata?.name,
          namespace: rb?.metadata?.namespace,
          subjects: rb?.subjects || [],
        }));
    } catch {
      // ignore
    }

    const events = args.includeEvents
      ? await this.fetchEvents(client, 'ClusterRole', args.name, 'default', args.eventsLimit)
      : [];

    const findings: Array<{
      severity: 'info' | 'warning' | 'critical';
      reason: string;
      message: string;
    }> = [];
    if (args.includeDiagnostics) {
      const rules = (cr as any)?.rules || [];
      const hasWildcardVerbs = rules.some((r: any) => (r.verbs || []).includes('*'));
      const hasWildcardResources = rules.some((r: any) => (r.resources || []).includes('*'));
      if (hasWildcardVerbs || hasWildcardResources) {
        findings.push({
          severity: 'warning',
          reason: 'BroadPermissions',
          message: 'ClusterRole uses wildcard verbs or resources',
        });
      }
    }

    const health = this.computeHealth(findings);
    return {
      resourceType: 'clusterrole',
      metadata: this.buildMeta(cr),
      rules: (cr as any)?.rules || [],
      related: { boundByCluster, boundByNamespaced },
      events,
      diagnostics: { health, findings },
    };
  }

  private async describeRoleBinding(
    client: KubernetesClient,
    args: {
      name: string;
      namespace: string;
      includeEvents: boolean;
      includeDiagnostics: boolean;
      eventsLimit: number;
    },
  ): Promise<any> {
    const rb = await client.rbac.readNamespacedRoleBinding({
      name: args.name,
      namespace: args.namespace,
    });

    // Resolve referenced role (existence check)
    const roleRef = (rb as any)?.roleRef || {};
    let roleExists: boolean | undefined = undefined;
    try {
      if (roleRef.kind === 'Role') {
        await client.rbac.readNamespacedRole({ name: roleRef.name, namespace: args.namespace });
        roleExists = true;
      } else if (roleRef.kind === 'ClusterRole') {
        await client.rbac.readClusterRole({ name: roleRef.name });
        roleExists = true;
      }
    } catch (error) {
      roleExists = apiStatusCode(error) === 404 ? false : undefined;
    }

    const events = args.includeEvents
      ? await this.fetchEvents(client, 'RoleBinding', args.name, args.namespace, args.eventsLimit)
      : [];

    const findings: Array<{
      severity: 'info' | 'warning' | 'critical';
      reason: string;
      message: string;
    }> = [];
    if (args.includeDiagnostics) {
      if ((rb as any)?.subjects?.length === 0) {
        findings.push({
          severity: 'warning',
          reason: 'NoSubjects',
          message: 'RoleBinding has no subjects',
        });
      }
      if (roleExists === false) {
        findings.push({
          severity: 'critical',
          reason: 'MissingReferencedRole',
          message: `${roleRef.kind} '${roleRef.name}' not found`,
        });
      }
    }

    const health = this.computeHealth(findings);
    return {
      resourceType: 'rolebinding',
      metadata: this.buildMeta(rb),
      roleRef,
      subjects: (rb as any)?.subjects || [],
      related: { roleExists },
      events,
      diagnostics: { health, findings },
    };
  }

  private async describeClusterRoleBinding(
    client: KubernetesClient,
    args: {
      name: string;
      includeEvents: boolean;
      includeDiagnostics: boolean;
      eventsLimit: number;
    },
  ): Promise<any> {
    const crb = await client.rbac.readClusterRoleBinding({ name: args.name });

    const roleRef = (crb as any)?.roleRef || {};
    let roleExists: boolean | undefined = undefined;
    try {
      if (roleRef.kind === 'ClusterRole') {
        await client.rbac.readClusterRole({ name: roleRef.name });
        roleExists = true;
      }
    } catch (error) {
      roleExists = apiStatusCode(error) === 404 ? false : undefined;
    }

    const events = args.includeEvents
      ? await this.fetchEvents(client, 'ClusterRoleBinding', args.name, 'default', args.eventsLimit)
      : [];

    const findings: Array<{
      severity: 'info' | 'warning' | 'critical';
      reason: string;
      message: string;
    }> = [];
    if (args.includeDiagnostics) {
      if ((crb as any)?.subjects?.length === 0) {
        findings.push({
          severity: 'warning',
          reason: 'NoSubjects',
          message: 'ClusterRoleBinding has no subjects',
        });
      }
      if (roleExists === false) {
        findings.push({
          severity: 'critical',
          reason: 'MissingReferencedClusterRole',
          message: `ClusterRole '${roleRef.name}' not found`,
        });
      }
    }

    const health = this.computeHealth(findings);
    return {
      resourceType: 'clusterrolebinding',
      metadata: this.buildMeta(crb),
      roleRef,
      subjects: (crb as any)?.subjects || [],
      related: { roleExists },
      events,
      diagnostics: { health, findings },
    };
  }

  private normalizeResourceType(input: string): {
    group?: string;
    version?: string;
    resource?: string;
  } {
    const raw = String(input || '').trim();
    const s = raw.toLowerCase();
    // Format: group/version/resource
    const slashParts = s.split('/').filter(Boolean);
    if (slashParts.length >= 3) {
      const [group, version, ...rest] = slashParts;
      const resource = rest.join('/');
      return { group, version, resource };
    }
    // Format: resource.group or resource.group/version
    if (s.includes('.')) {
      const [resourcePart, groupAndMaybeVersion] = s.split('.', 2);
      if (groupAndMaybeVersion.includes('/')) {
        const [group, version] = groupAndMaybeVersion.split('/', 2);
        return { group, version, resource: resourcePart };
      }
      return { group: groupAndMaybeVersion, resource: resourcePart };
    }
    // Format: version/resource (for core group)
    if (slashParts.length === 2) {
      const [version, resource] = slashParts;
      return { version, resource };
    }
    // Only resource or kind/shortname
    return { resource: s };
  }

  private async resolveApiResource(
    client: KubernetesClient,
    resourceType: string,
  ): Promise<{
    group: string; // empty string for core
    version: string;
    plural: string;
    namespaced: boolean;
    kind: string;
  }> {
    const parsed = this.normalizeResourceType(resourceType);

    // Helper to check matches against an APIResource entry
    const matches = (r: any, want: string): boolean => {
      const w = (want || '').toLowerCase();
      if (!w) return false;
      const name = String(r?.name || '').toLowerCase();
      const singular = String(r?.singularName || '').toLowerCase();
      const kind = String(r?.kind || '').toLowerCase();
      const shorts: string[] = Array.isArray(r?.shortNames)
        ? r.shortNames.map((x: any) => String(x).toLowerCase())
        : [];
      if (name.split('/')[0] === w) return true; // ignore subresources
      if (singular && singular === w) return true;
      if (kind && kind === w) return true;
      if (shorts.includes(w)) return true;
      // crude pluralization: if user provided singular like pod -> pods
      if (name.endsWith('s') && name.slice(0, -1) === w) return true;
      if (w.endsWith('s') && w.slice(0, -1) === name) return true;
      return false;
    };

    // 1) Try core /api/v1 when group is empty or unspecified
    const tryCore = parsed.group === undefined || parsed.group === '';
    if (tryCore) {
      const coreList = await client.getRaw<any>('/api/v1');
      const coreResources = (coreList?.resources || []).filter(
        (r: any) => !String(r?.name || '').includes('/'),
      );
      const target = coreResources.find((r: any) => matches(r, parsed.resource!));
      if (target) {
        return {
          group: '',
          version: 'v1',
          plural: target.name,
          namespaced: !!target.namespaced,
          kind: target.kind,
        };
      }
      // If user provided explicit version like v1/foo, we already tried core
      if (parsed.version && parsed.version !== 'v1') {
        // Not core v1, continue to /apis
      }
    }

    // 2) Enumerate API groups and versions
    const groupsList = await client.getRaw<any>('/apis');
    const groups: any[] = groupsList?.groups || [];

    const groupCandidates = parsed.group
      ? groups.filter((g: any) => String(g?.name || '').toLowerCase() === parsed.group)
      : groups;

    for (const g of groupCandidates) {
      const versions: any[] = g?.versions || [];
      // Prefer explicit version, then preferredVersion, then iterate
      const versionNames: string[] = parsed.version
        ? [parsed.version]
        : [g?.preferredVersion?.version, ...versions.map((v: any) => v.version)].filter(Boolean);

      const seen = new Set<string>();
      for (const ver of versionNames) {
        if (!ver || seen.has(ver)) continue;
        seen.add(ver);
        const list = await client.getRaw<any>(`/apis/${g.name}/${ver}`);
        const resources = (list?.resources || []).filter(
          (r: any) => !String(r?.name || '').includes('/'),
        );
        const target = resources.find((r: any) => matches(r, parsed.resource!));
        if (target) {
          return {
            group: String(g.name),
            version: String(ver),
            plural: String(target.name),
            namespaced: !!target.namespaced,
            kind: String(target.kind),
          };
        }
      }
    }

    throw new Error(
      `Could not resolve resource type '${resourceType}'. Try a fully-qualified form like group/version/resource or plural name.`,
    );
  }

  private async describeGenericResource(
    client: KubernetesClient,
    args: {
      resourceType: string;
      name: string;
      namespace?: string;
      includeEvents: boolean;
      includeDiagnostics: boolean;
      eventsLimit: number;
    },
  ): Promise<any> {
    const desc = await this.resolveApiResource(client, args.resourceType);

    // Build path
    const base = desc.group ? `/apis/${desc.group}/${desc.version}` : `/api/${desc.version}`;
    const namespacedPart = desc.namespaced ? `/namespaces/${args.namespace || 'default'}` : '';
    const path = `${base}${namespacedPart}/${desc.plural}/${args.name}`;

    const obj = await client.getRaw<any>(path);

    const eventNamespace = desc.namespaced ? args.namespace || 'default' : 'default';
    const events = args.includeEvents
      ? await this.fetchEvents(
          client,
          obj?.kind || desc.kind,
          args.name,
          eventNamespace,
          args.eventsLimit,
        )
      : [];

    const findings: Array<{
      severity: 'info' | 'warning' | 'critical';
      reason: string;
      message: string;
    }> = [];

    if (args.includeDiagnostics) {
      for (const e of (events || []).filter((e) => e.type === 'Warning').slice(0, 5)) {
        findings.push({
          severity: 'warning',
          reason: e.reason || 'WarningEvent',
          message: e.message || 'Warning event',
        });
      }
    }

    const health = this.computeHealth(findings);
    return {
      resourceType: `${desc.group || 'core'}/${desc.version}/${desc.plural}`,
      kind: obj?.kind || desc.kind,
      apiVersion: obj?.apiVersion || (desc.group ? `${desc.group}/${desc.version}` : desc.version),
      metadata: this.buildMeta(obj),
      spec: obj?.spec,
      status: obj?.status,
      events,
      diagnostics: { health, findings },
    };
  }
  private async describePod(
    client: KubernetesClient,
    args: {
      name: string;
      namespace: string;
      includeEvents: boolean;
      includeDiagnostics: boolean;
      eventsLimit: number;
      restartThreshold: number;
    },
  ): Promise<any> {
    const podOps = new PodOperations(client);
    const pod = await podOps.get(args.name, { namespace: args.namespace });
    const formatted = await podOps.getFormatted(args.name, { namespace: args.namespace });

    const events = args.includeEvents
      ? await this.fetchEvents(client, 'Pod', args.name, args.namespace, args.eventsLimit)
      : [];

    let metricsSummary: any | undefined;
    try {
      const metrics = await new MetricOperations(client).getPodMetricsByName(
        args.name,
        args.namespace,
      );
      if (metrics) {
        const cpuCores = (metrics.containers || [])
          .map((c: any) => this.parseCpuToCores(c.usage?.cpu))
          .filter((v): v is number => v !== undefined)
          .reduce((a, b) => a + b, 0);
        const memoryBytes = (metrics.containers || [])
          .map((c: any) => this.parseMemoryToBytes(c.usage?.memory))
          .filter((v): v is number => v !== undefined)
          .reduce((a, b) => a + b, 0);
        metricsSummary = {
          timestamp: metrics.timestamp,
          window: metrics.window,
          usage: { cpuCores, memoryBytes },
        };
      }
    } catch {
      // ignore metrics errors
    }

    const findings: Array<{
      severity: 'info' | 'warning' | 'critical';
      reason: string;
      message: string;
      recommendation?: string;
    }> = [];

    if (args.includeDiagnostics) {
      findings.push(...inspectPodBasics(pod, args));

      if (metricsSummary && (pod as any).spec?.containers?.length) {
        let cpuLimit = 0;
        let memLimit = 0;
        let hasAnyLimit = false;
        for (const c of (pod as any).spec.containers) {
          const cCpu = this.parseCpuToCores(c.resources?.limits?.cpu as any);
          const cMem = this.parseMemoryToBytes(c.resources?.limits?.memory as any);
          if (cCpu !== undefined) {
            hasAnyLimit = true;
            cpuLimit += cCpu;
          }
          if (cMem !== undefined) {
            hasAnyLimit = true;
            memLimit += cMem;
          }
        }
        if (hasAnyLimit) {
          const cpuUse = metricsSummary.usage.cpuCores as number | undefined;
          const memUse = metricsSummary.usage.memoryBytes as number | undefined;
          if (cpuUse !== undefined && cpuLimit > 0) {
            const pct = cpuUse / cpuLimit;
            if (pct >= 0.8) {
              findings.push({
                severity: pct >= 1 ? 'critical' : 'warning',
                reason: 'CpuLimitPressure',
                message: `CPU usage at ${(pct * 100).toFixed(0)}% of limit`,
                recommendation: 'Increase CPU limit or optimize CPU usage.',
              });
            }
          }
          if (memUse !== undefined && memLimit > 0) {
            const pct = memUse / memLimit;
            if (pct >= 0.8) {
              findings.push({
                severity: pct >= 1 ? 'critical' : 'warning',
                reason: 'MemoryLimitPressure',
                message: `Memory usage at ${(pct * 100).toFixed(0)}% of limit`,
                recommendation: 'Increase memory limit or reduce memory footprint.',
              });
            }
          }
        }
      }

      const recentWarnings = (events || []).filter((e) => e.type === 'Warning').slice(0, 5);
      for (const e of recentWarnings) {
        findings.push({
          severity: 'warning',
          reason: e.reason || 'WarningEvent',
          message: e.message || 'Warning event',
        });
      }
    }

    const health = this.computeHealth(findings);
    return { ...formatted, metrics: metricsSummary, events, diagnostics: { health, findings } };
  }

  private async describeService(
    client: KubernetesClient,
    args: {
      name: string;
      namespace: string;
      includeEvents: boolean;
      includeDiagnostics: boolean;
      eventsLimit: number;
    },
  ): Promise<any> {
    const svcOps = new ServiceOperations(client);
    const service = await svcOps.get(args.name, { namespace: args.namespace });
    const formatted = await svcOps.getFormatted(args.name, { namespace: args.namespace });

    const events = args.includeEvents
      ? await this.fetchEvents(client, 'Service', args.name, args.namespace, args.eventsLimit)
      : [];

    let endpoints: any = undefined;
    try {
      const ep = await svcOps.getEndpoints(args.name, { namespace: args.namespace });
      const subsets = (ep as any)?.subsets || [];
      const readyAddresses = subsets.flatMap((s: any) => s.addresses || []);
      const notReadyAddresses = subsets.flatMap((s: any) => s.notReadyAddresses || []);
      endpoints = {
        readyAddresses: readyAddresses.map((a: any) => a.ip),
        notReadyAddresses: notReadyAddresses.map((a: any) => a.ip),
        ports: subsets.flatMap((s: any) => s.ports || []),
      };
    } catch {
      // ignore
    }

    let selectedPodsSummary: any = undefined;
    try {
      const selector = (service as any)?.spec?.selector || {};
      const labelSelector = Object.keys(selector)
        .map((k) => `${k}=${selector[k]}`)
        .join(',');
      if (labelSelector) {
        const pods = await client.core.listNamespacedPod({
          namespace: args.namespace,
          labelSelector,
        });
        const items = (pods as any).items || [];
        const phases: Record<string, number> = {};
        let notReadyCount = 0;
        for (const p of items as any[]) {
          const ph = p.status?.phase || 'Unknown';
          phases[ph] = (phases[ph] || 0) + 1;
          const st = p.status?.containerStatuses || [];
          for (const cs of st) if (!cs.ready) notReadyCount++;
        }
        selectedPodsSummary = { count: items.length, phases, notReadyContainers: notReadyCount };
      }
    } catch {
      // ignore
    }

    const findings: Array<{
      severity: 'info' | 'warning' | 'critical';
      reason: string;
      message: string;
      recommendation?: string;
    }> = [];
    if (args.includeDiagnostics) {
      const selector = (service as any)?.spec?.selector || {};
      const hasSelector = selector && Object.keys(selector).length > 0;
      const readyCount = endpoints?.readyAddresses?.length || 0;
      if (hasSelector && endpoints && readyCount === 0) {
        findings.push({
          severity: 'critical',
          reason: 'NoReadyEndpoints',
          message: 'Service has no ready endpoints',
          recommendation: 'Verify selector matches running pods and pods expose matching ports.',
        });
      }
      if ((service as any)?.spec?.type === 'LoadBalancer') {
        const ingress = (service as any).status?.loadBalancer?.ingress || [];
        if (!ingress || ingress.length === 0) {
          findings.push({
            severity: 'warning',
            reason: 'LoadBalancerPending',
            message: 'LoadBalancer has no assigned ingress yet',
            recommendation: 'Check cloud controller manager and events for provisioning issues.',
          });
        }
      }
      for (const e of (events || []).filter((e) => e.type === 'Warning').slice(0, 5)) {
        findings.push({
          severity: 'warning',
          reason: e.reason || 'WarningEvent',
          message: e.message || 'Warning event',
        });
      }
    }

    const health = this.computeHealth(findings);
    return {
      ...formatted,
      related: { endpoints, selectedPods: selectedPodsSummary },
      events,
      diagnostics: { health, findings },
    };
  }

  private async describeDeployment(
    client: KubernetesClient,
    args: {
      name: string;
      namespace: string;
      includeEvents: boolean;
      includeDiagnostics: boolean;
      eventsLimit: number;
      restartThreshold: number;
    },
  ): Promise<any> {
    const depOps = new DeploymentOperations(client);
    const deployment = await depOps.get(args.name, { namespace: args.namespace });
    const formatted = await depOps.getFormatted(args.name, { namespace: args.namespace });

    const events = args.includeEvents
      ? await this.fetchEvents(client, 'Deployment', args.name, args.namespace, args.eventsLimit)
      : [];

    let podsSummary: any = undefined;
    try {
      const matchLabels = (deployment as any)?.spec?.selector?.matchLabels || {};
      const labelSelector = Object.keys(matchLabels)
        .map((k) => `${k}=${matchLabels[k]}`)
        .join(',');
      if (labelSelector) {
        const pods = await client.core.listNamespacedPod({
          namespace: args.namespace,
          labelSelector,
        });
        const items = (pods as any).items || [];
        const phases: Record<string, number> = {};
        let notReadyContainers = 0;
        let restartFindings = 0;
        for (const p of items as any[]) {
          const ph = p.status?.phase || 'Unknown';
          phases[ph] = (phases[ph] || 0) + 1;
          const st = p.status?.containerStatuses || [];
          for (const cs of st) {
            if (!cs.ready) notReadyContainers++;
            if ((cs.restartCount || 0) >= args.restartThreshold) restartFindings++;
          }
        }
        podsSummary = {
          count: items.length,
          phases,
          notReadyContainers,
          highRestartContainers: restartFindings,
        };
      }
    } catch {
      // ignore
    }

    let hpa: any = undefined;
    try {
      const hpas = await client.autoscaling.listNamespacedHorizontalPodAutoscaler({
        namespace: args.namespace,
      });
      const target = (hpas as any).items?.find(
        (h: any) =>
          h.spec?.scaleTargetRef?.kind === 'Deployment' &&
          h.spec?.scaleTargetRef?.name === args.name,
      );
      if (target) {
        hpa = {
          name: target.metadata?.name,
          minReplicas: target.spec?.minReplicas,
          maxReplicas: target.spec?.maxReplicas,
          currentReplicas: target.status?.currentReplicas,
          desiredReplicas: target.status?.desiredReplicas,
        };
      }
    } catch {
      // ignore
    }

    const findings: Array<{
      severity: 'info' | 'warning' | 'critical';
      reason: string;
      message: string;
      recommendation?: string;
    }> = [];
    if (args.includeDiagnostics) {
      findings.push(...inspectDeploymentBasics(deployment));
      for (const e of (events || []).filter((e) => e.type === 'Warning').slice(0, 5)) {
        findings.push({
          severity: 'warning',
          reason: e.reason || 'WarningEvent',
          message: e.message || 'Warning event',
        });
      }
    }

    const health = this.computeHealth(findings);
    return {
      ...formatted,
      related: { pods: podsSummary, hpa },
      events,
      diagnostics: { health, findings },
    };
  }

  private async describeConfigMap(
    client: KubernetesClient,
    args: {
      tracker: ReadCoverage;
      name: string;
      namespace: string;
      skipSanitize?: boolean;
      includeEvents: boolean;
      includeDiagnostics: boolean;
      eventsLimit: number;
    },
  ): Promise<any> {
    const cmOps = new ConfigMapOperations(client);
    const cm = await cmOps.get(args.name, {
      namespace: args.namespace,
      skipSanitize: !!args.skipSanitize,
    });

    let referencedBy: string[] | undefined = [];
    try {
      const pods = await client.core.listNamespacedPod({ namespace: args.namespace });
      const items = (pods as any).items || [];
      for (const p of items as any[]) {
        const podName = p.metadata?.name;
        const vMount = (p.spec?.volumes || []).some((v: any) => v.configMap?.name === args.name);
        const envFrom = (p.spec?.containers || []).some((c: any) =>
          (c.envFrom || []).some((ef: any) => ef.configMapRef?.name === args.name),
        );
        const envKeyRef = (p.spec?.containers || []).some((c: any) =>
          (c.env || []).some((e: any) => e?.valueFrom?.configMapKeyRef?.name === args.name),
        );
        if (podName && (vMount || envFrom || envKeyRef)) referencedBy.push(podName);
      }
      if (referencedBy.length > 20) args.tracker.truncate('Pod references are limited to 20.');
      referencedBy = referencedBy.slice(0, 20);
    } catch {
      referencedBy = undefined;
    }

    const events = args.includeEvents
      ? await this.fetchEvents(client, 'ConfigMap', args.name, args.namespace, args.eventsLimit)
      : [];

    const findings: Array<{
      severity: 'info' | 'warning' | 'critical';
      reason: string;
      message: string;
    }> = [];
    if (args.includeDiagnostics) {
      if (args.tracker.coverage.complete && referencedBy && referencedBy.length === 0) {
        findings.push({
          severity: 'info',
          reason: 'UnreferencedConfigMap',
          message: 'No pods reference this ConfigMap',
        });
      }
      for (const e of (events || []).filter((e) => e.type === 'Warning').slice(0, 5)) {
        findings.push({
          severity: 'warning',
          reason: e.reason || 'WarningEvent',
          message: e.message || 'Warning event',
        });
      }
    }
    const health = this.computeHealth(findings);

    return {
      resourceType: 'configmap',
      metadata: {
        name: (cm as any).metadata?.name,
        namespace: (cm as any).metadata?.namespace,
        uid: (cm as any).metadata?.uid,
        resourceVersion: (cm as any).metadata?.resourceVersion,
        generation: (cm as any).metadata?.generation,
        creationTimestamp: (cm as any).metadata?.creationTimestamp,
        labels: (cm as any).metadata?.labels || {},
        annotations: (cm as any).metadata?.annotations || {},
      },
      data: (cm as any).data || {},
      binaryData: (cm as any).binaryData ? Object.keys((cm as any).binaryData) : [],
      related: { referencedBy },
      events,
      diagnostics: { health, findings },
    };
  }

  private async describeSecret(
    client: KubernetesClient,
    args: {
      tracker: ReadCoverage;
      name: string;
      namespace: string;
      includeEvents: boolean;
      includeDiagnostics: boolean;
      eventsLimit: number;
    },
  ): Promise<any> {
    const secOps = new SecretOperations(client);
    const formatted = await secOps.getFormatted(args.name, { namespace: args.namespace });

    let referencedBy: string[] | undefined = [];
    try {
      const pods = await client.core.listNamespacedPod({ namespace: args.namespace });
      const items = (pods as any).items || [];
      for (const p of items as any[]) {
        const podName = p.metadata?.name;
        const vMount = (p.spec?.volumes || []).some((v: any) => v.secret?.secretName === args.name);
        const envFrom = (p.spec?.containers || []).some((c: any) =>
          (c.envFrom || []).some((ef: any) => ef.secretRef?.name === args.name),
        );
        const envKeyRef = (p.spec?.containers || []).some((c: any) =>
          (c.env || []).some((e: any) => e?.valueFrom?.secretKeyRef?.name === args.name),
        );
        if (podName && (vMount || envFrom || envKeyRef)) referencedBy.push(podName);
      }
      if (referencedBy.length > 20) args.tracker.truncate('Pod references are limited to 20.');
      referencedBy = referencedBy.slice(0, 20);
    } catch {
      referencedBy = undefined;
    }

    const events = args.includeEvents
      ? await this.fetchEvents(client, 'Secret', args.name, args.namespace, args.eventsLimit)
      : [];

    const findings: Array<{
      severity: 'info' | 'warning' | 'critical';
      reason: string;
      message: string;
    }> = [];
    if (args.includeDiagnostics) {
      if (args.tracker.coverage.complete && referencedBy && referencedBy.length === 0) {
        findings.push({
          severity: 'info',
          reason: 'UnreferencedSecret',
          message: 'No pods reference this Secret',
        });
      }
      for (const e of (events || []).filter((e) => e.type === 'Warning').slice(0, 5)) {
        findings.push({
          severity: 'warning',
          reason: e.reason || 'WarningEvent',
          message: e.message || 'Warning event',
        });
      }
    }
    const health = this.computeHealth(findings);
    return { ...formatted, related: { referencedBy }, events, diagnostics: { health, findings } };
  }
}
