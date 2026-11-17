import { z } from 'zod';
import type { MCPServerConfig } from '../bridge/MCPBridge.js';
import { DEFAULT_CODE_MODE_DISABLED_TOOLS } from '../../utils/ToolPolicy.js';

export const CodeModeConfigSchema = z.object({
  workspaceDir: z.string().default('./workspace'),
  enablePII: z.boolean().default(false),
  disabledTools: z.array(z.string().min(1)).default([...DEFAULT_CODE_MODE_DISABLED_TOOLS]),
  sandbox: z
    .object({
      memoryLimitMb: z.number().int().min(8).optional(),
      timeoutMs: z.number().int().min(1).optional(),
    })
    .default({}),
  servers: z
    .array(
      z.object({
        name: z.string(),
        command: z.string(),
        args: z.array(z.string()).optional(),
        env: z.record(z.string(), z.string()).optional(),
        timeoutMs: z.number().optional(),
      }),
    )
    .default([]),
});

export type CodeModeConfig = z.infer<typeof CodeModeConfigSchema>;

export function parseCodeModeConfig(raw: unknown): CodeModeConfig {
  return CodeModeConfigSchema.parse(raw);
}

export function toBridgeConfig(config: CodeModeConfig): MCPServerConfig[] {
  return config.servers.map((server) => ({
    name: server.name,
    command: server.command,
    args: server.args,
    env: server.env,
    timeoutMs: server.timeoutMs,
  }));
}
