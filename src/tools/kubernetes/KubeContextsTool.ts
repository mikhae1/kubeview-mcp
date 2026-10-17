import type { Tool } from '@modelcontextprotocol/server';
import type { BaseTool } from './BaseTool.js';
import type { KubernetesClient } from '../../kubernetes/KubernetesClient.js';
import { readOnlyAnnotations } from '../../utils/ToolPolicy.js';

export class KubeContextsTool implements BaseTool {
  readonly kubeConfigOnly = true;

  readonly tool: Tool = {
    name: 'kube_contexts',
    title: 'List Kubernetes Contexts',
    description:
      'List the kubeconfig contexts that tools may target via their `context` argument, with MCP_KUBE_CONTEXTS aliases, cluster, default namespace, and which context is the default. Reads kubeconfig only; does not contact clusters.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        defaultContext: { type: 'string' },
        contexts: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              aliases: { type: 'array', items: { type: 'string' } },
              cluster: { type: 'string' },
              namespace: { type: 'string' },
              isDefault: { type: 'boolean' },
            },
            required: ['name', 'aliases', 'namespace', 'isDefault'],
          },
        },
      },
      required: ['contexts'],
    },
    annotations: readOnlyAnnotations('List Kubernetes Contexts'),
  };

  async execute(_params: unknown, client: KubernetesClient) {
    return client.describeContexts();
  }
}
