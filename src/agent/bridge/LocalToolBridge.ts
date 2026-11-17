import type { MCPServer } from '../../server/MCPServer.js';
import type { MCPBridgeOptions, ToolBridge, ToolRegistration } from './MCPBridge.js';
import { PIITokenizer } from '../security/PIITokenizer.js';
import { normalizeQualifiedToolName } from '../../security/SensitiveToolApproval.js';
import { PERMANENT_CODE_MODE_DENIALS } from '../../utils/ToolPolicy.js';

/** Standalone code mode uses the same internal catalog as run_code, without a nested server. */
export class LocalToolBridge implements ToolBridge {
  private readonly registrations: ToolRegistration[];
  private readonly piiTokenizer?: PIITokenizer;

  constructor(
    private readonly server: MCPServer,
    options: MCPBridgeOptions = {},
  ) {
    if (options.enablePII) this.piiTokenizer = new PIITokenizer();
    const denied = new Set([
      ...PERMANENT_CODE_MODE_DENIALS,
      ...(options.deniedTools ?? []).map(normalizeQualifiedToolName),
    ]);
    this.registrations = server
      .getTools()
      .filter((tool) => !denied.has(tool.name))
      .map((tool) => ({
        server: 'kubeview-mcp',
        toolName: tool.name,
        qualifiedName: `kubeview-mcp__${tool.name}`,
        tool,
      }));
  }

  getRegisteredTools(): ToolRegistration[] {
    return this.registrations;
  }

  async callTool(qualifiedName: string, args: unknown): Promise<unknown> {
    const registration = this.registrations.find((tool) => tool.qualifiedName === qualifiedName);
    if (!registration) throw new Error(`Tool ${qualifiedName} not found or disabled`);
    const params = this.piiTokenizer ? this.piiTokenizer.tokenize(args) : args;
    const result = await this.server.executeTool(registration.toolName, params);
    return this.piiTokenizer ? this.piiTokenizer.detokenize(result) : result;
  }

  async close(): Promise<void> {
    await this.server.stop();
  }
}
