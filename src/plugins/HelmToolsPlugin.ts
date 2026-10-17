import winston from 'winston';
import {
  type HelmBaseTool,
  HelmListTool,
  HelmGetTool,
  HelmDebugTool,
} from '../tools/helm/index.js';
import { KubeBackedToolsPlugin } from './KubeBackedToolsPlugin.js';

/**
 * Plugin that registers Helm tools with the MCP server
 */
export class HelmToolsPlugin extends KubeBackedToolsPlugin<HelmBaseTool> {
  name = 'helm-tools';

  protected createToolInstances(): HelmBaseTool[] {
    return [new HelmListTool(), new HelmGetTool(), new HelmDebugTool()];
  }

  static getCommandNames(): string[] {
    return new HelmToolsPlugin().createToolInstances().map((tool) => tool.tool.name);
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
    return (
      process.env.MCP_DISABLE_HELM_PLUGIN === 'true' || process.env.MCP_DISABLE_HELM_PLUGIN === '1'
    );
  }

  static async executeCommand(commandName: string, params: Record<string, unknown>): Promise<any> {
    if (
      process.env.MCP_DISABLE_HELM_PLUGIN === 'true' ||
      process.env.MCP_DISABLE_HELM_PLUGIN === '1'
    ) {
      throw new Error('Helm plugin is disabled');
    }

    const logger = this.createLogger();
    if (logger) {
      logger.info(`Executing Helm command: ${commandName}`, { params });
    }

    try {
      const result = await new HelmToolsPlugin().runStandalone(commandName, params);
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
    this.logger?.info('HelmToolsPlugin shutting down...');
  }
}
