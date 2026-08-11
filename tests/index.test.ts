import { VERSION, createServerForMode } from '../src/index.js';

describe('Kubernetes MCP Server', () => {
  it('should have a valid semver version', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('exposes only run_code and the two guarded tools in code mode', async () => {
    const previousMode = process.env.MCP_MODE;
    process.env.MCP_MODE = 'code';
    let server;
    try {
      server = await createServerForMode('code', {
        skipTransportErrorHandling: true,
        skipGracefulShutdown: true,
      });
      const tools = server.getTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual(['kube_exec', 'kube_port', 'run_code']);
      expect(tools.find((tool) => tool.name === 'kube_exec')?.annotations).toMatchObject({
        destructiveHint: true,
        readOnlyHint: false,
      });
      expect(tools.find((tool) => tool.name === 'kube_port')?.annotations).toMatchObject({
        destructiveHint: false,
        readOnlyHint: false,
      });
    } finally {
      await server?.stop();
      if (previousMode === undefined) delete process.env.MCP_MODE;
      else process.env.MCP_MODE = previousMode;
    }
  });

  it.each([
    ['tools', false],
    ['all', true],
  ] as const)('keeps the %s mode sensitive-tool surface unchanged', async (mode, hasRunCode) => {
    const previousMode = process.env.MCP_MODE;
    process.env.MCP_MODE = mode;
    let server;
    try {
      server = await createServerForMode(mode, {
        skipTransportErrorHandling: true,
        skipGracefulShutdown: true,
      });
      const names = server.getTools().map((tool) => tool.name);
      expect(names).toContain('kube_exec');
      expect(names).toContain('kube_port');
      expect(names.includes('run_code')).toBe(hasRunCode);
    } finally {
      await server?.stop();
      if (previousMode === undefined) delete process.env.MCP_MODE;
      else process.env.MCP_MODE = previousMode;
    }
  });
});
