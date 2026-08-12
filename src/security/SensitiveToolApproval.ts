import { createHash, randomBytes } from 'node:crypto';
import {
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
  type CallToolResult,
  type InputRequiredResult,
  type RequestStateCodec,
  type ServerContext,
  type Tool,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import { POD_EXEC_TOOL_NAME, normalizeToolName } from '../utils/ToolPolicy.js';

export const GUARDED_TOOL_NAMES = [POD_EXEC_TOOL_NAME] as const;

type GuardedToolName = (typeof GUARDED_TOOL_NAMES)[number];

interface ApprovalState {
  kind: 'code-mode-sensitive-tool-approval';
  toolName: GuardedToolName;
  argumentsHash: string;
}

const approvalResponseSchema = z.object({
  approved: z.boolean(),
});

const defaultApprovalStateCodec = createRequestStateCodec<ApprovalState>({
  key: randomBytes(32),
  ttlSeconds: 600,
});

export function isGuardedToolName(toolName: string): toolName is GuardedToolName {
  return (GUARDED_TOOL_NAMES as readonly string[]).includes(normalizeQualifiedToolName(toolName));
}

export function normalizeQualifiedToolName(toolName: string): string {
  return normalizeToolName(toolName);
}

export function withSensitiveToolAnnotations(tool: Tool): Tool {
  const toolName = normalizeQualifiedToolName(tool.name);
  if (toolName === POD_EXEC_TOOL_NAME) {
    return {
      ...tool,
      annotations: {
        ...tool.annotations,
        title: 'Execute command in pod (approval required)',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    };
  }

  return tool;
}

export class SensitiveToolApprovalGuard {
  constructor(
    private readonly stateCodec: RequestStateCodec<ApprovalState> = defaultApprovalStateCodec,
  ) {}

  public get requestStateVerifier() {
    return (state: string, context: ServerContext) => this.stateCodec.verify(state, context);
  }

  public async authorizeAndExecute(
    toolName: string,
    params: unknown,
    context: ServerContext | undefined,
    execute: () => Promise<unknown>,
  ): Promise<unknown | InputRequiredResult> {
    const normalizedToolName = normalizeQualifiedToolName(toolName);
    if (!isGuardedToolName(normalizedToolName)) {
      throw new Error(`Tool '${toolName}' is not configured for sensitive-tool approval`);
    }

    if (!context) {
      return this.denied(
        normalizedToolName,
        'Sensitive tools require an interactive MCP approval context.',
      );
    }

    const argumentsHash = hashArguments(params);
    const state = context.mcpReq.requestState<ApprovalState>();

    if (state === undefined) {
      const requestState = await this.stateCodec.mint(
        {
          kind: 'code-mode-sensitive-tool-approval',
          toolName: normalizedToolName,
          argumentsHash,
        },
        context,
      );

      return inputRequired({
        inputRequests: {
          approval: inputRequired.elicit({
            message: buildApprovalMessage(normalizedToolName, params),
            requestedSchema: approvalResponseSchema,
          }),
        },
        requestState,
      });
    }

    if (!isMatchingApprovalState(state, normalizedToolName, argumentsHash)) {
      return this.denied(
        normalizedToolName,
        'Approval state does not match the requested tool and arguments.',
      );
    }

    const response = acceptedContent(
      context.mcpReq.inputResponses,
      'approval',
      approvalResponseSchema,
    );
    if (response?.approved !== true) {
      return this.denied(normalizedToolName, 'User approval was declined or cancelled.');
    }

    return execute();
  }

  private denied(toolName: GuardedToolName, reason: string): CallToolResult {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: false,
            tool: toolName,
            approval: 'denied',
            error: reason,
          }),
        },
      ],
    };
  }
}

export const sensitiveToolApprovalGuard = new SensitiveToolApprovalGuard();

function isMatchingApprovalState(
  state: ApprovalState,
  toolName: GuardedToolName,
  argumentsHash: string,
): boolean {
  return (
    state !== null &&
    typeof state === 'object' &&
    state.kind === 'code-mode-sensitive-tool-approval' &&
    state.toolName === toolName &&
    state.argumentsHash === argumentsHash
  );
}

function hashArguments(params: unknown): string {
  const canonical = JSON.stringify(sortJsonValue(params ?? {}));
  return createHash('sha256').update(canonical).digest('hex');
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonValue);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entryValue]) => entryValue !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entryValue]) => [key, sortJsonValue(entryValue)]),
    );
  }
  return value;
}

function buildApprovalMessage(toolName: GuardedToolName, params: unknown): string {
  const input = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};

  if (toolName === POD_EXEC_TOOL_NAME) {
    return [
      'Approve execution of a command inside a Kubernetes pod?',
      `Namespace: ${display(input.namespace, 'default')}`,
      `Pod: ${display(input.podName, '(missing)')}`,
      `Container: ${display(input.container, 'first container')}`,
      `Command: ${displayExecCommand(input)}`,
      `Shell: ${display(input.shell, '/bin/sh')}`,
      `Timeout: ${display(input.timeoutSeconds, 60)} seconds`,
      'This command can modify container files or processes and may access workload credentials or networks.',
    ].join('\n');
  }

  throw new Error(`Unsupported guarded tool: ${toolName}`);
}

function displayExecCommand(input: Record<string, unknown>): string {
  if (Array.isArray(input.args)) return JSON.stringify(input.args);
  if (typeof input.command === 'string') return input.command;
  if (typeof input.argv === 'string') return input.argv;
  return '(missing)';
}

function display(value: unknown, fallback: string | number): string {
  if (value === undefined || value === null || value === '') return String(fallback);
  return typeof value === 'string' ? value : JSON.stringify(value);
}
