import {
  Server,
  isInputRequiredResult,
  type LoggingLevel,
  type Resource,
  type ResourceTemplateType,
  type ServerContext,
  type Tool,
  type Transport,
} from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { LoggingLevelSchema } from '@modelcontextprotocol/core';
import winston from 'winston';
import TransportStream from 'winston-transport';
import { isSensitiveMaskEnabled, maskObjectDeep } from '../utils/SensitiveData.js';
import { isMcpToolResult } from '../utils/McpToolResult.js';
import { PlanStepTool } from '../tools/meta/PlanStepTool.js';
import { StringDecoder } from 'node:string_decoder';
import { sensitiveToolApprovalGuard } from '../security/SensitiveToolApproval.js';

const LOG_LEVEL_ORDER: LoggingLevel[] = [
  'debug',
  'info',
  'notice',
  'warning',
  'error',
  'critical',
  'alert',
  'emergency',
];

const WINSTON_TO_MCP_LEVEL: Record<string, LoggingLevel> = {
  error: 'error',
  warn: 'warning',
  info: 'info',
  http: 'notice',
  verbose: 'notice',
  debug: 'debug',
  silly: 'debug',
};

class MCPLoggingTransport extends TransportStream {
  constructor(
    private readonly server: Server,
    private readonly getClientLevel: () => LoggingLevel | undefined,
  ) {
    super({ level: 'silly' });
  }

  private shouldSend(level: LoggingLevel): boolean {
    const clientLevel = this.getClientLevel();
    if (!clientLevel) return false;

    const requestedIdx = LOG_LEVEL_ORDER.indexOf(clientLevel);
    const currentIdx = LOG_LEVEL_ORDER.indexOf(level);
    if (requestedIdx === -1 || currentIdx === -1) return false;

    return currentIdx >= requestedIdx;
  }

  private serialize(info: winston.Logform.TransformableInfo): unknown {
    const { level: logLevel, message, timestamp, stack, ...meta } = info as any;
    const cleanMeta = Object.fromEntries(
      Object.entries(meta).filter(([key]) => typeof key === 'string' && !key.startsWith('Symbol(')),
    );

    if (Object.keys(cleanMeta).length === 0 && stack) {
      return stack;
    }

    if (Object.keys(cleanMeta).length === 0) {
      return stack || message;
    }

    return { level: logLevel, message, timestamp, stack, ...cleanMeta };
  }

  log(info: winston.Logform.TransformableInfo, callback: () => void): void {
    setTimeout(() => this.emit('logged', info), 0);

    const mappedLevel =
      WINSTON_TO_MCP_LEVEL[info.level as keyof typeof WINSTON_TO_MCP_LEVEL] ?? 'notice';
    if (this.shouldSend(mappedLevel)) {
      // Best-effort: do not throw if transport is not connected yet
      this.server
        .sendLoggingMessage({
          level: mappedLevel,
          logger: 'kubeview-mcp',
          data: this.serialize(info),
        })
        .catch(() => undefined);
    }

    callback();
  }
}

/**
 * Plugin interface for extending MCP server functionality
 */
export interface MCPPlugin {
  name: string;
  initialize(server: MCPServer): Promise<void>;
  shutdown?(): Promise<void>;
  /**
   * Optional hook invoked when a new conversation starts.
   * Servers typically receive a tools listing at the beginning of a session,
   * so this hook is called from the ListTools handler.
   */
  onNewConversation?(): Promise<void>;
}

/**
 * Tool registry entry
 */
interface ToolEntry {
  tool: Tool;
  handler: (params: any, context?: ServerContext) => Promise<any>;
}

/**
 * Prompt registry entry
 */
interface PromptEntry {
  name: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
  getMessages: (
    args?: Record<string, string>,
  ) => Promise<Array<{ role: 'user' | 'assistant'; content: { type: 'text'; text: string } }>>;
}

/**
 * Core MCP Server implementation for Kubernetes operations
 */
export interface MCPServerOptions {
  skipTransportErrorHandling?: boolean;
  skipGracefulShutdown?: boolean;
}

export class MCPServer {
  private static readonly MAX_MALFORMED_STDIN_LOGS = 5;
  private server: Server;
  private transport?: Transport;
  private logger: winston.Logger;
  private hasLoggedStartupBegin = false;
  private hasLoggedStartupSuccess = false;
  private clientLoggingLevel?: LoggingLevel;
  private tools: Map<string, ToolEntry> = new Map();
  private resources: Map<string, Resource> = new Map();
  private resourceTemplates: Map<string, ResourceTemplateType> = new Map();
  private plugins: Map<string, MCPPlugin> = new Map();
  private prompts: Map<string, PromptEntry> = new Map();
  private planStepTool?: PlanStepTool;
  private isShuttingDown = false;
  private stdinChunkBuffer = '';
  private malformedStdinCount = 0;
  private readonly stdinDecoder = new StringDecoder('utf8');
  private readonly logMalformedPayloadPreview =
    process.env.MCP_LOG_MALFORMED_PAYLOAD_PREVIEW === 'true' ||
    process.env.MCP_LOG_MALFORMED_PAYLOAD_PREVIEW === '1';
  private options: MCPServerOptions;
  private eventListeners: Array<{
    target: any;
    event: string;
    handler: (...args: any[]) => void;
  }> = [];

  constructor(options: MCPServerOptions = {}) {
    this.options = options;

    // Initialize MCP server (capabilities first so logging transport can use it)
    this.server = new Server(
      {
        name: 'kubeview-mcp',
        version: '',
      },
      {
        capabilities: {
          tools: {},
          resources: {},
          prompts: {},
          logging: {},
        },
        requestState: {
          verify: sensitiveToolApprovalGuard.requestStateVerifier,
        },
      },
    );

    this.clientLoggingLevel = this.parseLoggingLevel(process.env.MCP_CLIENT_LOG_LEVEL);

    // Initialize Winston logger (stderr only to avoid interfering with MCP stdout)
    this.logger = this.createLogger();

    // Set up handlers
    this.setupHandlers();

    // Set up graceful shutdown (skip in tests to avoid process listeners)
    if (!this.options.skipGracefulShutdown) {
      this.setupGracefulShutdown();
    }

    const mcpMode = process.env.MCP_MODE?.toLowerCase();
    if (mcpMode !== 'code') {
      this.registerBuiltInTools();
    }

    this.logger.info('MCPServer initialized');
  }

  private registerBuiltInTools(): void {
    this.planStepTool = new PlanStepTool();

    this.registerTool(this.planStepTool.tool, async (params: unknown) => {
      return this.planStepTool!.execute(params);
    });

    const searchTool: Tool = {
      name: 'search_tools',
      description: 'Search registered tools by name or description.',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Search query applied to tool names and descriptions.',
          },
          limit: {
            type: 'integer',
            description: 'Maximum number of tools to return.',
            minimum: 1,
            default: 10,
          },
        },
        required: ['query'],
      },
    };

    this.registerTool(searchTool, async (params: { query: string; limit?: number }) => {
      const query = params.query?.toLowerCase() ?? '';
      const limit = Math.min(Math.max(params.limit ?? 10, 1), 50);
      const matches = Array.from(this.tools.values())
        .map((entry) => entry.tool)
        .filter((tool) => {
          const nameMatch = tool.name.toLowerCase().includes(query);
          const descriptionMatch = (tool.description ?? '').toLowerCase().includes(query);
          return nameMatch || descriptionMatch;
        })
        .slice(0, limit)
        .map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        }));

      return {
        total: matches.length,
        tools: matches,
      };
    });
  }

  /**
   * Add an event listener and track it for cleanup
   */
  private addTrackedListener(target: any, event: string, handler: (...args: any[]) => void): void {
    target.on(event, handler);
    this.eventListeners.push({ target, event, handler });
  }

  /**
   * Remove all tracked event listeners
   */
  private removeAllListeners(): void {
    for (const { target, event, handler } of this.eventListeners) {
      try {
        target.removeListener(event, handler);
      } catch {
        // Ignore errors during cleanup
      }
    }
    this.eventListeners = [];
  }

  private isStdioTransport(transport: Transport | undefined): transport is StdioServerTransport {
    return transport instanceof StdioServerTransport;
  }

  /**
   * Set up stdio-specific error handling for the transport.
   */
  private setupStdioTransportErrorHandling(): void {
    // Handle connection errors in the transport
    // StdioServerTransport uses the process stdin/stdout directly
    this.addTrackedListener(process.stdin, 'error', (error) => {
      this.logger.error('Transport stdin error:', error);
      // Don't throw - log and continue
    });

    this.addTrackedListener(process.stdout, 'error', (error) => {
      this.logger.error('Transport stdout error:', error);
      // Don't throw - log and continue
    });

    // Add additional error event listeners to catch more issues
    if (process.stdin.on && typeof process.stdin.on === 'function') {
      this.addTrackedListener(process.stdin, 'close', () => {
        this.logger.warn('Transport stdin closed unexpectedly');
        this.gracefulRestart();
      });
    }

    if (process.stdout.on && typeof process.stdout.on === 'function') {
      this.addTrackedListener(process.stdout, 'close', () => {
        this.logger.warn('Transport stdout closed unexpectedly');
        this.gracefulRestart();
      });
    }
  }

  /**
   * Attempt to gracefully restart the stdio server connection
   */
  private async gracefulRestart(): Promise<void> {
    if (this.isShuttingDown || !this.isStdioTransport(this.transport)) return;

    this.logger.info('Attempting to gracefully restart server connection...');

    try {
      // Close existing connection
      await this.server.close();

      // Small delay to allow resources to be released
      await new Promise((resolve) => setTimeout(resolve, 500));

      // Create a new transport instance since the old one might be in an invalid state
      this.transport = new StdioServerTransport();

      // Reconnect
      await this.server.connect(this.transport);
      this.logger.info('Server connection restarted successfully');
    } catch (error) {
      this.logger.error('Failed to restart server connection', error);

      // If we get an error about the transport already being started,
      // try to create a completely new server instance
      if (
        error instanceof Error &&
        error.message.includes('StdioServerTransport already started')
      ) {
        this.logger.info('Attempting to create new server instance...');
        try {
          // Re-initialize the server
          this.server = new Server(
            {
              name: 'kubeview-mcp',
              version: '',
            },
            {
              capabilities: {
                tools: {},
                resources: {},
                prompts: {},
                logging: {},
              },
              requestState: {
                verify: sensitiveToolApprovalGuard.requestStateVerifier,
              },
            },
          );

          // Recreate the transport
          this.transport = new StdioServerTransport();

          // Re-register all handlers
          this.setupHandlers();

          // Reconnect
          await this.server.connect(this.transport);
          this.logger.info('Server reconnected with new instance successfully');
        } catch (nestedError) {
          this.logger.error('Failed to create new server instance', nestedError);
        }
      }
    }
  }

  /**
   * Set up request handlers for MCP protocol
   */
  private setupHandlers(): void {
    // Allow clients to request server log level for notifications
    this.server.setRequestHandler('logging/setLevel', async (request) => {
      this.clientLoggingLevel = request.params.level;
      this.logger.info(`Client logging level set to ${request.params.level}`);
      return {};
    });

    // Handle tool listing
    this.server.setRequestHandler('tools/list', async () => {
      // Notify plugins that a new conversation has started. Most MCP clients
      // request tool listings at the start of a session.
      for (const plugin of this.plugins.values()) {
        if (typeof plugin.onNewConversation === 'function') {
          try {
            await plugin.onNewConversation();
          } catch (err) {
            this.logger.warn('Plugin onNewConversation hook failed', {
              plugin: plugin.name,
              error: err,
            });
          }
        }
      }
      const tools = Array.from(this.tools.values()).map((entry) => entry.tool);
      this.logger.debug(`Listing ${tools.length} tools`);
      return { tools };
    });

    // Handle tool execution
    this.server.setRequestHandler('tools/call', async (request, context) => {
      const toolEntry = this.tools.get(request.params.name);

      if (!toolEntry) {
        const error = `Tool not found: ${request.params.name}`;
        this.logger.error(error);
        throw new Error(error);
      }

      const argsForLog = isSensitiveMaskEnabled()
        ? maskObjectDeep(request.params.arguments)
        : request.params.arguments;
      this.logger.info(`Executing tool: ${request.params.name}`, {
        arguments: argsForLog,
      });

      try {
        const result = await toolEntry.handler(request.params.arguments, context);

        if (isInputRequiredResult(result)) {
          return result;
        }
        if (isMcpToolResult(result)) {
          return result;
        }
        const outputPayload = isSensitiveMaskEnabled() ? maskObjectDeep(result) : result;
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(outputPayload, null, 2),
            },
          ],
        };
      } catch (error) {
        this.logger.error(`Tool execution failed: ${request.params.name}`, error);
        throw error;
      }
    });

    // Handle resource listing
    this.server.setRequestHandler('resources/list', async () => {
      const resources = Array.from(this.resources.values());
      this.logger.debug(`Listing ${resources.length} resources`);
      return { resources };
    });

    // Handle resource reading
    this.server.setRequestHandler('resources/read', async (request) => {
      const resource = this.resources.get(request.params.uri);

      if (!resource) {
        const error = `Resource not found: ${request.params.uri}`;
        this.logger.error(error);
        throw new Error(error);
      }

      this.logger.info(`Reading resource: ${request.params.uri}`);

      // If the resource has text content directly attached (custom extension for this server)
      // or if we store content in a separate map.
      // For now, let's assume we might extend the Resource type or store it separately.
      // But wait, the Resource interface from SDK doesn't have 'text'.
      // We should probably store the content in a separate map or extend the type locally.
      // Let's check how we register it.

      // Since we are defining the server, we can cast it or look it up.
      // Let's assume we store content in a parallel map or cast to any.
      const content = (resource as any).text || `Resource content for ${request.params.uri}`;

      return {
        contents: [
          {
            type: 'text',
            text: content,
            uri: request.params.uri,
            mimeType: resource.mimeType,
          },
        ],
      };
    });

    // Handle resource template listing
    this.server.setRequestHandler('resources/templates/list', async () => {
      const templates = Array.from(this.resourceTemplates.values());
      this.logger.debug(`Listing ${templates.length} resource templates`);
      return { resourceTemplates: templates };
    });

    // Handle prompt listing
    this.server.setRequestHandler('prompts/list', async () => {
      const prompts = Array.from(this.prompts.values()).map((entry) => ({
        name: entry.name,
        description: entry.description,
        arguments: entry.arguments,
      }));
      this.logger.debug(`Listing ${prompts.length} prompts`);
      return { prompts };
    });

    // Handle prompt getting
    this.server.setRequestHandler('prompts/get', async (request) => {
      const promptEntry = this.prompts.get(request.params.name);
      if (!promptEntry) {
        const error = `Prompt not found: ${request.params.name}`;
        this.logger.error(error);
        throw new Error(error);
      }

      this.logger.info(`Getting prompt: ${request.params.name}`);
      const messages = await promptEntry.getMessages(request.params.arguments);
      return {
        description: promptEntry.description,
        messages,
      };
    });
  }

  /**
   * Register a tool with the MCP server
   */
  public registerTool(
    tool: Tool,
    handler: (params: any, context?: ServerContext) => Promise<any>,
  ): void {
    if (this.tools.has(tool.name)) {
      this.logger.warn(`Tool already registered: ${tool.name}, overwriting`);
    }

    this.tools.set(tool.name, { tool, handler });
    this.logger.info(`Registered tool: ${tool.name}`);
  }

  /**
   * Get all registered tools
   */
  public getTools(): Tool[] {
    return Array.from(this.tools.values()).map((t) => t.tool);
  }

  /**
   * Execute a tool directly (for internal use, e.g., from run_code sandbox)
   */
  public async executeTool(toolName: string, params: unknown): Promise<unknown> {
    const toolEntry = this.tools.get(toolName);
    if (!toolEntry) {
      throw new Error(`Tool not found: ${toolName}`);
    }
    return toolEntry.handler(params);
  }

  /**
   * Register a resource with the MCP server
   */
  public registerResource(resource: Resource): void {
    if (this.resources.has(resource.uri)) {
      this.logger.warn(`Resource already registered: ${resource.uri}, overwriting`);
    }

    this.resources.set(resource.uri, resource);
    this.logger.info(`Registered resource: ${resource.uri}`);
  }

  /**
   * Register a prompt with the MCP server
   */
  public registerPrompt(prompt: PromptEntry): void {
    if (this.prompts.has(prompt.name)) {
      this.logger.warn(`Prompt already registered: ${prompt.name}, overwriting`);
    }

    this.prompts.set(prompt.name, prompt);
    this.logger.info(`Registered prompt: ${prompt.name}`);
  }

  /**
   * Load and initialize a plugin
   */
  public async loadPlugin(plugin: MCPPlugin): Promise<void> {
    if (this.plugins.has(plugin.name)) {
      throw new Error(`Plugin already loaded: ${plugin.name}`);
    }

    this.logger.info(`Loading plugin: ${plugin.name}`);

    try {
      await plugin.initialize(this);
      this.plugins.set(plugin.name, plugin);
      this.logger.info(`Plugin loaded successfully: ${plugin.name}`);
    } catch (error) {
      this.logger.error(`Failed to load plugin: ${plugin.name}`, error);
      throw error;
    }
  }

  /**
   * Get a loaded plugin by name
   */
  public getPlugin(name: string): MCPPlugin | undefined {
    return this.plugins.get(name);
  }

  /**
   * Start the MCP server
   */
  public async start(): Promise<void> {
    await this.startWithTransport(new StdioServerTransport());
  }

  /**
   * Start the MCP server with an explicit transport.
   */
  public async startWithTransport(transport: Transport): Promise<void> {
    this.logStartupBegin();
    this.transport = transport;

    try {
      if (this.options.skipTransportErrorHandling) {
        // Simple connection for tests
        await this.server.connect(transport);
      } else if (this.isStdioTransport(transport)) {
        this.setupStdioTransportErrorHandling();
        await this.connectStdioWithErrorHandling(transport);
      } else {
        await this.server.connect(transport);
      }
      this.logStartupSuccess();
    } catch (error) {
      this.logger.error('Failed to start MCP server', error);
      throw error;
    }
  }

  /**
   * Connect to stdio with improved error handling
   */
  private async connectStdioWithErrorHandling(transport: StdioServerTransport): Promise<void> {
    // Validate incoming JSON-RPC frames without disrupting SDK listeners.
    const validateChunk = (chunk: Buffer | string): void => {
      try {
        const asString = Buffer.isBuffer(chunk) ? this.stdinDecoder.write(chunk) : chunk;
        if (asString) this.inspectIncomingTransportData(asString);
      } catch (error) {
        this.logger.warn('Failed to inspect incoming MCP transport data', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };

    if (typeof process.stdin.prependListener === 'function') {
      process.stdin.prependListener('data', validateChunk);
      this.eventListeners.push({
        target: process.stdin,
        event: 'data',
        handler: validateChunk,
      });
    } else {
      this.addTrackedListener(process.stdin, 'data', validateChunk);
    }

    // Connect to the transport
    await this.server.connect(transport);
  }

  /**
   * Inspect newline-delimited JSON-RPC messages and emit user-friendly diagnostics.
   */
  private inspectIncomingTransportData(chunk: string): void {
    this.stdinChunkBuffer += chunk;
    const lines = this.stdinChunkBuffer.split(/\r?\n/);
    this.stdinChunkBuffer = lines.pop() ?? '';

    for (const line of lines) {
      this.inspectTransportLine(line);
    }
  }

  private inspectTransportLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    try {
      JSON.parse(trimmed);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const payloadPreview =
        this.logMalformedPayloadPreview && !isSensitiveMaskEnabled()
          ? `${trimmed.slice(0, 160)}${trimmed.length > 160 ? '...' : ''}`
          : undefined;

      if (this.malformedStdinCount < MCPServer.MAX_MALFORMED_STDIN_LOGS) {
        this.logger.warn('MCP transport connection issue: malformed JSON-RPC payload', {
          reason: message,
          payloadPreview,
          payloadLength: trimmed.length,
          hint: 'Check that the client sends one valid JSON object per line to stdin.',
        });
      } else if (this.malformedStdinCount === MCPServer.MAX_MALFORMED_STDIN_LOGS) {
        this.logger.warn('Additional malformed MCP transport payloads are being suppressed');
      }

      this.malformedStdinCount += 1;
    }
  }

  /**
   * Stop the MCP server
   */
  public async stop(): Promise<void> {
    await this.shutdown(true);
  }

  /**
   * Release application resources after a per-request transport has already closed.
   */
  public async cleanupAfterTransportClose(): Promise<void> {
    await this.shutdown(false);
  }

  private async shutdown(closeServer: boolean): Promise<void> {
    if (this.isShuttingDown) {
      return;
    }

    this.isShuttingDown = true;
    this.logger.info('Stopping MCP server...');

    // Remove all tracked event listeners
    this.removeAllListeners();

    // Shutdown plugins
    for (const [name, plugin] of this.plugins) {
      if (plugin.shutdown) {
        try {
          await plugin.shutdown();
          this.logger.info(`Plugin shutdown complete: ${name}`);
        } catch (error) {
          this.logger.error(`Plugin shutdown failed: ${name}`, error);
        }
      }
    }

    if (closeServer) {
      await this.server.close();
    }
    this.logger.info('MCP server stopped');
  }

  /**
   * Set up graceful shutdown handling
   */
  private setupGracefulShutdown(): void {
    const shutdown = async (signal: string) => {
      this.logger.info(`Received ${signal}, initiating graceful shutdown...`);
      await this.stop();
      process.exit(0);
    };

    this.addTrackedListener(process, 'SIGINT', () => shutdown('SIGINT'));
    this.addTrackedListener(process, 'SIGTERM', () => shutdown('SIGTERM'));

    this.addTrackedListener(process, 'uncaughtException', (error) => {
      this.logger.error('Uncaught exception:', error);
      shutdown('uncaughtException');
    });

    this.addTrackedListener(process, 'unhandledRejection', (reason) => {
      this.logger.error('Unhandled rejection:', reason);
      shutdown('unhandledRejection');
    });
  }

  /**
   * Get the logger instance
   */
  public getLogger(): winston.Logger {
    return this.logger;
  }

  /**
   * Get the underlying MCP server instance
   */
  public getServer(): Server {
    return this.server;
  }

  /**
   * Clean up resources and event listeners (useful for tests)
   */
  public cleanup(): void {
    this.removeAllListeners();
  }

  /**
   * Emit the standard startup-begin log once, even if startup is split across phases.
   */
  public logStartupBegin(): void {
    if (this.hasLoggedStartupBegin) {
      return;
    }

    this.hasLoggedStartupBegin = true;
    this.logger.info('Starting MCP server...');
  }

  /**
   * Emit the standard startup-success log once, even if startup is split across phases.
   */
  public logStartupSuccess(): void {
    if (this.hasLoggedStartupSuccess) {
      return;
    }

    this.hasLoggedStartupSuccess = true;
    this.logger.info('MCP server started successfully');
  }

  /**
   * Build a stderr-only logger with optional file output and MCP log forwarding.
   */
  private createLogger(): winston.Logger {
    // Some environments shim winston; only call errors() when it's actually a function.
    const rawErrors = (winston.format as any).errors;
    const errorFormatter = typeof rawErrors === 'function' ? rawErrors({ stack: true }) : undefined;

    const splatFormatter = (winston.format as any).splat
      ? (winston.format as any).splat()
      : winston.format.combine();

    const baseFormat = winston.format.combine(
      winston.format.timestamp(),
      errorFormatter ?? winston.format.combine(),
      splatFormatter,
    );

    const printfFactory = (winston.format as any).printf;
    const colorizeFactory = (winston.format as any).colorize;

    const streamCtor = (winston.transports as any).Stream;
    const consoleCtor = (winston.transports as any).Console;
    const stderrTransport = streamCtor
      ? new streamCtor({
          stream: process.stderr,
          handleExceptions: false,
          format: winston.format.combine(
            typeof colorizeFactory === 'function' ? colorizeFactory() : winston.format.combine(),
            typeof printfFactory === 'function'
              ? printfFactory(
                  ({ level, message, timestamp, stack, ...meta }: Record<string, unknown>) => {
                    const rest = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
                    const printable = stack || message;
                    return `${timestamp} [${level}] ${printable}${rest}`;
                  },
                )
              : winston.format.combine(),
          ),
        })
      : new consoleCtor({
          stderrLevels: ['error', 'warn', 'info', 'verbose', 'debug', 'silly'],
          consoleWarnLevels: ['warn'],
        });

    const transports: winston.transport[] = [stderrTransport];

    // Optional file logging controlled by env
    const isFileLogEnabled =
      process.env.MCP_LOG_ENABLE === 'true' || process.env.MCP_LOG_ENABLE === '1';
    if (isFileLogEnabled) {
      const logFilePath = process.env.MCP_LOG_FILE || 'kubeview-mcp.log';
      transports.push(
        new winston.transports.File({
          filename: logFilePath,
          format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
        }),
      );
    }

    const logger = winston.createLogger({
      level: process.env.MCP_LOG_LEVEL || 'info',
      format: baseFormat,
      transports,
      exitOnError: false,
    });

    // Forward logs to the MCP client only when explicitly requested
    if (typeof (logger as any).add === 'function') {
      logger.add(new MCPLoggingTransport(this.server, () => this.clientLoggingLevel));
    }

    return logger;
  }

  private parseLoggingLevel(level?: string): LoggingLevel | undefined {
    if (!level) return undefined;
    const normalized = level.toLowerCase();
    const match = LoggingLevelSchema.safeParse(normalized);
    return match.success ? match.data : undefined;
  }
}
