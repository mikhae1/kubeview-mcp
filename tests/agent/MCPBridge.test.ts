import { MCPBridge } from '../../src/agent/bridge/MCPBridge.js';

describe('MCPBridge sensitive-tool denial', () => {
  it('hides denied tools and rejects qualified-name calls before client dispatch', async () => {
    const bridge = new MCPBridge([], { deniedTools: ['kube_exec', 'kube_port'] });
    const registry = (bridge as any).toolRegistry as Map<string, unknown>;
    registry.set('cluster__kube_exec', {
      qualifiedName: 'cluster__kube_exec',
      server: 'cluster',
      toolName: 'kube_exec',
      tool: { name: 'kube_exec', inputSchema: { type: 'object' } },
    });
    registry.set('cluster__kube_list', {
      qualifiedName: 'cluster__kube_list',
      server: 'cluster',
      toolName: 'kube_list',
      tool: { name: 'kube_list', inputSchema: { type: 'object' } },
    });

    expect(bridge.getRegisteredTools().map((tool) => tool.toolName)).toEqual(['kube_list']);
    await expect(
      bridge.callTool('cluster__kube_exec', { podName: 'api-0', command: 'id' }),
    ).rejects.toThrow('no interactive approval context');
  });
});
