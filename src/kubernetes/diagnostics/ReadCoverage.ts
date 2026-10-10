import type { KubernetesClient } from '../KubernetesClient.js';
import type { CollectionCoverage, ResourceRef } from './types.js';

export function apiStatusCode(error: any): number | undefined {
  const value =
    error?.statusCode ??
    error?.response?.statusCode ??
    error?.response?.status ??
    error?.body?.code ??
    error?.code;
  const code = Number(value);
  return Number.isFinite(code) ? code : undefined;
}

const API_CLIENTS = new Set([
  'core',
  'apps',
  'batch',
  'networking',
  'storage',
  'autoscaling',
  'policy',
  'discovery',
  'rbac',
  'authorization',
  'customObjects',
]);

/** Per-call observation of reads, including errors caught by resource operations.
 * The original client and API instances are never modified or shared with the tracker.
 */
export class ReadCoverage {
  readonly coverage: CollectionCoverage & { skippedReads: string[] } = {
    complete: true,
    timedOut: false,
    resourcesInspected: 0,
    errors: [],
    truncations: [],
    skippedReads: [],
  };
  private readonly inspected = new Set<string>();

  skip(reason: string): void {
    if (!this.coverage.skippedReads.includes(reason)) this.coverage.skippedReads.push(reason);
  }

  truncate(reason: string): void {
    this.coverage.complete = false;
    if (!this.coverage.truncations.includes(reason)) this.coverage.truncations.push(reason);
  }

  private observe(result: any, operation: string, resource: ResourceRef): void {
    const objects = result?.items ?? (result?.metadata ? [result] : []);
    for (const object of objects) {
      const meta = object?.metadata;
      if (!meta?.name) continue;
      this.inspected.add(
        meta.uid ??
          `${object.kind ?? resource.kind}/${meta.namespace ?? resource.namespace}/${meta.name}`,
      );
    }
    this.coverage.resourcesInspected = this.inspected.size;
    if (result?.metadata?._continue || result?.metadata?.continue) {
      this.truncate(`${operation} has unvisited pages.`);
    }
  }

  recordError(error: unknown, operation: string, resource: ResourceRef): void {
    const statusCode = apiStatusCode(error);
    const code = (error as any)?.code;
    const timedOut =
      statusCode === 408 ||
      statusCode === 504 ||
      ['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ABORT_ERR'].includes(code) ||
      /timeout|timed out/i.test((error as any)?.message ?? '');
    const reason = timedOut
      ? 'timeout'
      : statusCode === 401 || statusCode === 403
        ? 'forbidden'
        : statusCode === 404
          ? 'not_found'
          : 'unavailable';
    this.coverage.complete = false;
    this.coverage.timedOut ||= timedOut;
    if (
      !this.coverage.errors.some(
        (entry) =>
          entry.operation === operation &&
          entry.resource.name === resource.name &&
          entry.resource.namespace === resource.namespace &&
          entry.reason === reason,
      )
    ) {
      this.coverage.errors.push({
        operation,
        resource,
        reason,
        ...(statusCode === undefined ? {} : { statusCode }),
      });
    }
  }

  private async read(
    operation: string,
    resource: ResourceRef,
    fn: () => Promise<any>,
  ): Promise<any> {
    try {
      const result = await fn();
      this.observe(result, operation, resource);
      return result;
    } catch (error) {
      this.recordError(error, operation, resource);
      throw error;
    }
  }

  client(client: KubernetesClient): KubernetesClient {
    const apis = new Map<string, object>();
    return new Proxy(client, {
      get: (target, property) => {
        const value = Reflect.get(target, property, target);
        if (property === 'getRaw') {
          return (path: string) => {
            const pathname = path.split('?')[0];
            const parts = pathname.split('/');
            const nsIndex = parts.findIndex(
              (part, index) => part === 'namespaces' && Boolean(parts[index + 2]),
            );
            const offset = nsIndex >= 0 ? nsIndex + 2 : parts[1] === 'apis' ? 4 : 3;
            const resource = {
              kind: parts[offset] ?? 'API',
              name: parts[offset + 1] ?? '*',
              namespace: nsIndex >= 0 ? parts[nsIndex + 1] : '*',
            };
            return this.read(`GET ${pathname}`, resource, () => value.call(target, path));
          };
        }
        if (typeof property === 'string' && API_CLIENTS.has(property) && value) {
          if (!apis.has(property)) {
            apis.set(
              property,
              new Proxy(value, {
                get: (api, method) => {
                  const fn = Reflect.get(api, method, api);
                  if (typeof fn !== 'function') return fn;
                  if (typeof method !== 'string' || !/^(list|read|get|connectGet)/.test(method))
                    return fn.bind(api);
                  return (...args: any[]) => {
                    const params = args[0] ?? {};
                    const kind = method
                      .replace(/^(list|read|get|connectGet)(Namespaced)?/, '')
                      .replace(/ForAllNamespaces$|Status$|WithHttpInfo$/g, '');
                    return this.read(
                      `${property}.${method}`,
                      {
                        kind,
                        name: params.name ?? '*',
                        namespace: params.namespace ?? '*',
                      },
                      () => fn.apply(api, args),
                    );
                  };
                },
              }),
            );
          }
          return apis.get(property);
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }
}
