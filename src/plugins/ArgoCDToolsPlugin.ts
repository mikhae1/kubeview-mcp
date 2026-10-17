import winston from 'winston';
import { type ArgoCDBaseTool, ArgoCDAppTool } from '../tools/argocd/index.js';
import { KubeBackedToolsPlugin } from './KubeBackedToolsPlugin.js';

/**
 * Plugin that registers ArgoCD tools with the MCP server
 */
export class ArgoCDToolsPlugin extends KubeBackedToolsPlugin<ArgoCDBaseTool> {
  name = 'argocd-tools';

  protected createToolInstances(): ArgoCDBaseTool[] {
    return [new ArgoCDAppTool()];
  }

  static getCommandNames(): string[] {
    return new ArgoCDToolsPlugin().createToolInstances().map((tool) => tool.tool.name);
  }

  private static createLogger(): winston.Logger | undefined {
    if (!process.env.MCP_LOG_LEVEL) {
      return undefined;
    }
    return winston.createLogger({
      level: process.env.MCP_LOG_LEVEL,
      format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
      transports: [
        new winston.transports.Console({
          stderrLevels: ['error', 'warn', 'info', 'verbose', 'debug', 'silly'],
          format: winston.format.combine(winston.format.colorize(), winston.format.simple()),
        }),
      ],
    });
  }

  protected isDisabled(): boolean {
    const mode = process.env.MCP_ARGOCD_TOOLS?.trim().toLowerCase();
    if (mode === 'on') return false;
    if (mode === 'off') return true;
    return (
      process.env.MCP_DISABLE_ARGOCD_PLUGIN === 'true' ||
      process.env.MCP_DISABLE_ARGOCD_PLUGIN === '1'
    );
  }

  protected async validate(): Promise<void> {
    return;
  }

  static async executeCommand(commandName: string, params: Record<string, unknown>): Promise<any> {
    if (
      process.env.MCP_ARGOCD_TOOLS?.trim().toLowerCase() === 'off' ||
      (process.env.MCP_ARGOCD_TOOLS === undefined &&
        (process.env.MCP_DISABLE_ARGOCD_PLUGIN === 'true' ||
          process.env.MCP_DISABLE_ARGOCD_PLUGIN === '1'))
    ) {
      throw new Error('ArgoCD plugin is disabled');
    }

    const logger = this.createLogger();
    if (logger) {
      logger.info(`Executing ArgoCD command: ${commandName}`, { params });
    }

    try {
      const result = await new ArgoCDToolsPlugin().runStandalone(commandName, params);
      if (logger) {
        logger.debug(`Command ${commandName} completed successfully`);
      }
      return result;
    } catch (error) {
      if (logger) {
        logger.error(`Command ${commandName} failed`, { error });
      }
      throw error;
    }
  }

  async shutdown(): Promise<void> {
    this.logger?.info('ArgoCDToolsPlugin shutting down...');
  }
}
