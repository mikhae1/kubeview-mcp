import { VERSION, createServerForMode, getMCPMode } from '../src/index.js';

describe('Kubernetes MCP Server', () => {
  it('should have a valid semver version', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('defaults unset and unknown MCP_MODE values to code', () => {
    const previous = process.env.MCP_MODE;
    try {
      delete process.env.MCP_MODE;
      expect(getMCPMode()).toBe('code');
      process.env.MCP_MODE = 'legacy-full';
      expect(getMCPMode()).toBe('code');
    } finally {
      if (previous === undefined) delete process.env.MCP_MODE;
      else process.env.MCP_MODE = previous;
    }
  });

  it('exposes only run_code and guarded pod exec in code mode', async () => {
    const previousMode = process.env.MCP_MODE;
    process.env.MCP_MODE = 'code';
    let server;
    try {
      server = await createServerForMode('code', {
        skipTransportErrorHandling: true,
        skipGracefulShutdown: true,
      });
      const tools = server.getTools();
      expect(tools.map((tool) => tool.name)).toEqual(['run_code', 'kube_pod_exec']);
      for (const tool of tools) {
        expect(tool.title).toBeTruthy();
        expect(tool.annotations).toMatchObject({
          readOnlyHint: expect.any(Boolean),
          destructiveHint: expect.any(Boolean),
          idempotentHint: expect.any(Boolean),
          openWorldHint: expect.any(Boolean),
        });
        expect(tool.outputSchema).toBeDefined();
        expect(JSON.stringify(tool.inputSchema)).not.toContain('"optional"');
      }
      expect(tools.find((tool) => tool.name === 'kube_pod_exec')?.annotations).toMatchObject({
        destructiveHint: true,
        readOnlyHint: false,
      });
    } finally {
      await server?.stop();
      if (previousMode === undefined) delete process.env.MCP_MODE;
      else process.env.MCP_MODE = previousMode;
    }
  });

  it.each(['code', 'all'] as const)('keeps the %s mode fixed at two tools', async (mode) => {
    const previousMode = process.env.MCP_MODE;
    process.env.MCP_MODE = mode;
    let server;
    try {
      server = await createServerForMode(mode, {
        skipTransportErrorHandling: true,
        skipGracefulShutdown: true,
      });
      const names = server.getTools().map((tool) => tool.name);
      expect(names).toEqual(['run_code', 'kube_pod_exec']);
    } finally {
      await server?.stop();
      if (previousMode === undefined) delete process.env.MCP_MODE;
      else process.env.MCP_MODE = previousMode;
    }
  });

  it('exposes the deterministic six-tool base in direct tools mode', async () => {
    const previousArgo = process.env.MCP_ARGO_TOOLS;
    const previousArgoCD = process.env.MCP_ARGOCD_TOOLS;
    process.env.MCP_ARGO_TOOLS = 'off';
    process.env.MCP_ARGOCD_TOOLS = 'off';
    const server = await createServerForMode('tools', {
      skipTransportErrorHandling: true,
      skipGracefulShutdown: true,
    });
    try {
      const tools = server.getTools();
      expect(tools.map((tool) => tool.name)).toEqual([
        'kube_list',
        'kube_get',
        'kube_logs',
        'kube_contexts',
        'helm',
        'kube_pod_exec',
      ]);
      for (const tool of tools) {
        expect(tool.title).toBeTruthy();
        expect(tool.outputSchema).toBeDefined();
        expect(JSON.stringify(tool.inputSchema)).not.toContain('"optional"');
      }
    } finally {
      await server.stop();
      if (previousArgo === undefined) delete process.env.MCP_ARGO_TOOLS;
      else process.env.MCP_ARGO_TOOLS = previousArgo;
      if (previousArgoCD === undefined) delete process.env.MCP_ARGOCD_TOOLS;
      else process.env.MCP_ARGOCD_TOOLS = previousArgoCD;
    }
  });

  it('exposes eight deterministic direct tools when both optional domains are on', async () => {
    const previousArgo = process.env.MCP_ARGO_TOOLS;
    const previousArgoCD = process.env.MCP_ARGOCD_TOOLS;
    process.env.MCP_ARGO_TOOLS = 'on';
    process.env.MCP_ARGOCD_TOOLS = 'on';
    const server = await createServerForMode('tools', {
      skipTransportErrorHandling: true,
      skipGracefulShutdown: true,
    });
    try {
      expect(server.getTools().map((tool) => tool.name)).toEqual([
        'kube_list',
        'kube_get',
        'kube_logs',
        'kube_contexts',
        'helm',
        'kube_pod_exec',
        'argo',
        'argocd',
      ]);
    } finally {
      await server.stop();
      if (previousArgo === undefined) delete process.env.MCP_ARGO_TOOLS;
      else process.env.MCP_ARGO_TOOLS = previousArgo;
      if (previousArgoCD === undefined) delete process.env.MCP_ARGOCD_TOOLS;
      else process.env.MCP_ARGOCD_TOOLS = previousArgoCD;
    }
  });

  it('does not expose the consolidated Helm tool when the Helm plugin is disabled', async () => {
    const previousHelm = process.env.MCP_DISABLE_HELM_PLUGIN;
    const previousArgo = process.env.MCP_ARGO_TOOLS;
    const previousArgoCD = process.env.MCP_ARGOCD_TOOLS;
    process.env.MCP_DISABLE_HELM_PLUGIN = '1';
    process.env.MCP_ARGO_TOOLS = 'off';
    process.env.MCP_ARGOCD_TOOLS = 'off';
    const server = await createServerForMode('tools', {
      skipTransportErrorHandling: true,
      skipGracefulShutdown: true,
    });
    try {
      expect(server.getTools().map((tool) => tool.name)).not.toContain('helm');
    } finally {
      await server.stop();
      if (previousHelm === undefined) delete process.env.MCP_DISABLE_HELM_PLUGIN;
      else process.env.MCP_DISABLE_HELM_PLUGIN = previousHelm;
      if (previousArgo === undefined) delete process.env.MCP_ARGO_TOOLS;
      else process.env.MCP_ARGO_TOOLS = previousArgo;
      if (previousArgoCD === undefined) delete process.env.MCP_ARGOCD_TOOLS;
      else process.env.MCP_ARGOCD_TOOLS = previousArgoCD;
    }
  });

  it('rejects ambiguous pod-exec command inputs before requesting approval', async () => {
    const server = await createServerForMode('code', {
      skipTransportErrorHandling: true,
      skipGracefulShutdown: true,
    });
    try {
      await expect(
        server.executeTool('kube_pod_exec', {
          podName: 'api-0',
          command: 'echo harmless',
          argv: '/bin/rm -f /tmp/data',
        }),
      ).rejects.toThrow('Invalid arguments');
    } finally {
      await server.stop();
    }
  });

  it('makes port-forward discoverable only inside run_code after explicit opt-in', async () => {
    const previous = process.env.MCP_CODE_MODE_DISABLED_TOOLS;
    process.env.MCP_CODE_MODE_DISABLED_TOOLS = '';
    const server = await createServerForMode('code', {
      skipTransportErrorHandling: true,
      skipGracefulShutdown: true,
    });
    try {
      expect(server.getTools().map((tool) => tool.name)).toEqual(['run_code', 'kube_pod_exec']);
      expect(server.getTools().find((tool) => tool.name === 'run_code')?.annotations).toMatchObject(
        {
          readOnlyHint: false,
          openWorldHint: true,
        },
      );
      const result = (await server.executeTool('run_code', {
        code: `return {
          port: typeof tools.kubernetes.portForward,
          exec: typeof tools.kubernetes.podExec,
          disabled: tools.disabled()
        };`,
      })) as any;
      expect(result.result.port).toBe('function');
      expect(result.result.exec).toBe('undefined');
      expect(result.result.disabled).toEqual([
        expect.objectContaining({ name: 'kube_pod_exec', configurable: false }),
      ]);
    } finally {
      await server.stop();
      if (previous === undefined) delete process.env.MCP_CODE_MODE_DISABLED_TOOLS;
      else process.env.MCP_CODE_MODE_DISABLED_TOOLS = previous;
    }
  });

  it('rejects unknown configurable code-mode capability names', async () => {
    const previous = process.env.MCP_CODE_MODE_DISABLED_TOOLS;
    process.env.MCP_CODE_MODE_DISABLED_TOOLS = 'not_a_capability';
    try {
      await expect(
        createServerForMode('code', {
          skipTransportErrorHandling: true,
          skipGracefulShutdown: true,
        }),
      ).rejects.toThrow('Unknown code-mode disabled tool');
    } finally {
      if (previous === undefined) delete process.env.MCP_CODE_MODE_DISABLED_TOOLS;
      else process.env.MCP_CODE_MODE_DISABLED_TOOLS = previous;
    }
  });

  it.each(['kube_exec', 'kube_port', 'kube_log', 'search_tools', 'plan_step'])(
    'does not retain the obsolete public name %s',
    async (name) => {
      const server = await createServerForMode('code', {
        skipTransportErrorHandling: true,
        skipGracefulShutdown: true,
      });
      try {
        expect(server.getTools().some((tool) => tool.name === name)).toBe(false);
        await expect(server.executeTool(name, {})).rejects.toThrow(`Tool not found: ${name}`);
      } finally {
        await server.stop();
      }
    },
  );
});
