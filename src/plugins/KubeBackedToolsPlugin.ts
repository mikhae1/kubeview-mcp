import type { Tool } from '@modelcontextprotocol/server';
import type { MCPServer } from '../server/MCPServer.js';
import type { KubernetesClient } from '../kubernetes/KubernetesClient.js';
import {
  KubeContextError,
  runInKubeContext,
  splitContextArgument,
  withContextParameter,
} from '../kubernetes/KubeContexts.js';
import { BaseToolsPlugin } from './BaseToolsPlugin.js';
import { KubernetesToolsPlugin } from './KubernetesToolsPlugin.js';

export interface KubeBackedTool {
  tool: Tool;
  execute(params: any, client?: KubernetesClient): Promise<any>;
}

/**
 * Base for plugins whose tools read through the shared Kubernetes client and fall back to a CLI
 * (helm, argo, argocd). Handles the per-call `context` argument for both paths.
 */
export abstract class KubeBackedToolsPlugin<
  TTool extends KubeBackedTool,
> extends BaseToolsPlugin<TTool> {
  private kubernetesPlugin?: KubernetesToolsPlugin;

  async initialize(server: MCPServer): Promise<void> {
    const k8sPlugin = server.getPlugin('kubernetes-tools');
    if (k8sPlugin instanceof KubernetesToolsPlugin) {
      this.kubernetesPlugin = k8sPlugin;
    }
    return super.initialize(server);
  }

  /** Run one command without an MCP server (CLI usage). */
  protected async runStandalone(commandName: string, params: Record<string, unknown>) {
    this.kubernetesPlugin = new KubernetesToolsPlugin();
    this.commands = this.createToolInstances();
    this.buildCommandMap();
    return this.runCommandByName(commandName, params);
  }

  protected toolDefinition(command: TTool): Tool {
    return withContextParameter(command.tool);
  }

  protected getHandlerForTool(tool: TTool): (params: any) => Promise<any> {
    return async (params: any) => {
      const { context, args } = splitContextArgument(params);
      const { client, contextName } = await this.connect(context);
      const execPromise = runInKubeContext(contextName, () => tool.execute(args, client));
      const label = tool.tool?.name || 'tool';
      return this.withTimeout(execPromise, this.computeGlobalTimeoutMs(args), label);
    };
  }

  /**
   * Resolve the context first so CLI fallbacks never reach a context the API path would reject,
   * then try the shared API client. Tools fall back to their CLI when the client is unavailable.
   */
  private async connect(
    requested?: string,
  ): Promise<{ client?: KubernetesClient; contextName?: string }> {
    const k8s = this.kubernetesPlugin;
    if (!k8s) {
      if (requested) {
        throw new KubeContextError(
          'Kubernetes context selection requires the kubernetes-tools plugin',
        );
      }
      return {};
    }

    let contextName: string;
    try {
      contextName = k8s.resolveContextName(requested);
    } catch (error) {
      if (requested || error instanceof KubeContextError) throw error;
      this.logger?.debug('Kubeconfig unavailable; tools will use CLI defaults', { error });
      return {};
    }

    try {
      return { client: await k8s.createOrReuseClient(contextName), contextName };
    } catch (error) {
      this.logger?.debug('Kubernetes API client unavailable; tools will use CLI fallback', {
        error,
      });
      return { contextName };
    }
  }
}
