import type { Tool } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { BaseTool } from './BaseTool.js';
import type { KubernetesClient } from '../../kubernetes/KubernetesClient.js';
import {
  DiagnosticCollector,
  normalizeWorkloadKind,
} from '../../kubernetes/diagnostics/DiagnosticCollector.js';
import type { DiagnoseResult } from '../../kubernetes/diagnostics/types.js';
import { readOnlyAnnotations } from '../../utils/ToolPolicy.js';

export type {
  DiagnoseInput,
  DiagnoseResult,
  DiagnosticFinding,
  DiagnosticEvidence,
  CollectionCoverage,
  CollectionError,
  ResourceRef,
  WorkloadKind,
} from '../../kubernetes/diagnostics/types.js';

const inputSchema = z
  .object({
    resourceType: z.string().trim().min(1).default('pod'),
    name: z.string().trim().min(1),
    namespace: z.string().trim().min(1).optional(),
    includeLogs: z.boolean().optional(),
    timeoutMs: z.number().int().min(1).max(60000).optional(),
  })
  .strict();
const refSchema = {
  type: 'object',
  properties: {
    kind: { type: 'string' },
    name: { type: 'string' },
    namespace: { type: 'string' },
    uid: { type: 'string' },
  },
  required: ['kind', 'name', 'namespace'],
};
const strings = { type: 'array', items: { type: 'string' } };

export class KubeDiagnoseTool implements BaseTool {
  readonly tool: Tool = {
    name: 'kube_diagnose',
    title: 'Diagnose Kubernetes Workloads',
    description:
      'Diagnose a named Pod, Deployment, StatefulSet, DaemonSet, ReplicaSet, Job, or CronJob using owned workloads, events, required configuration/storage references, and bounded failing-container logs. Returns evidence-backed findings and explicit collection gaps; no exec or mutations. Resource types default to pod and accept case-insensitive singular/plural names. Available through tools.kubernetes.diagnose in code mode.',
    inputSchema: {
      type: 'object',
      properties: {
        resourceType: {
          type: 'string',
          minLength: 1,
          default: 'pod',
          description:
            'Pod, Deployment, StatefulSet, DaemonSet, ReplicaSet, Job, or CronJob; singular/plural, case-insensitive. Defaults to pod.',
        },
        name: { type: 'string', minLength: 1, description: 'Name of the workload to diagnose.' },
        namespace: {
          type: 'string',
          minLength: 1,
          description: 'Namespace; defaults to the current context, then default.',
        },
        includeLogs: {
          type: 'boolean',
          default: true,
          description: 'Collect bounded current/previous log tails from failing containers.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 1,
          maximum: 60000,
          default: 4000,
          description:
            'Total collection deadline. Longer calls also require a matching sandbox timeout.',
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        target: refSchema,
        context: { type: 'string' },
        observedAt: { type: 'string' },
        health: { type: 'string', enum: ['healthy', 'degraded', 'unknown'] },
        summary: { type: 'string' },
        findings: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              reason: { type: 'string' },
              severity: { type: 'string', enum: ['info', 'warning', 'critical'] },
              resource: refSchema,
              message: { type: 'string' },
              evidenceRefs: strings,
              nextChecks: strings,
              historical: { type: 'boolean' },
              container: { type: 'string' },
              timestamp: { type: 'string' },
              possibleCause: { type: 'string' },
            },
            required: [
              'reason',
              'severity',
              'resource',
              'message',
              'evidenceRefs',
              'nextChecks',
              'historical',
            ],
          },
        },
        evidence: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              type: { type: 'string', enum: ['resource', 'event', 'dependency', 'log'] },
              resource: refSchema,
              details: { type: 'object', additionalProperties: true },
            },
            required: ['id', 'type', 'resource', 'details'],
          },
        },
        coverage: {
          type: 'object',
          properties: {
            complete: { type: 'boolean' },
            timedOut: { type: 'boolean' },
            resourcesInspected: { type: 'integer' },
            truncations: strings,
            errors: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  operation: { type: 'string' },
                  resource: refSchema,
                  reason: {
                    type: 'string',
                    enum: ['forbidden', 'not_found', 'timeout', 'unavailable'],
                  },
                  statusCode: { type: 'integer' },
                },
                required: ['operation', 'resource', 'reason'],
              },
            },
          },
          required: ['complete', 'timedOut', 'resourcesInspected', 'errors', 'truncations'],
        },
      },
      required: [
        'target',
        'context',
        'observedAt',
        'health',
        'summary',
        'findings',
        'evidence',
        'coverage',
      ],
    },
    annotations: readOnlyAnnotations('Diagnose Kubernetes Workloads'),
  };

  async execute(params: unknown, client: KubernetesClient): Promise<DiagnoseResult> {
    const input = inputSchema.parse(params);
    normalizeWorkloadKind(input.resourceType);
    return new DiagnosticCollector(client, input).collect();
  }
}
