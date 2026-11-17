import type { MCPServer } from '../../src/server/MCPServer.js';
import { LocalToolBridge } from '../../src/agent/bridge/LocalToolBridge.js';

it('keeps standalone discovery and dispatch behind the same tool policy', async () => {
  const server = {
    getTools: () =>
      ['kube_list', 'kube_diagnose', 'kube_pod_exec', 'kube_port_forward'].map((name) => ({
        name,
        inputSchema: { type: 'object' },
      })),
    executeTool: jest.fn(async () => ({ items: [{ name: 'example' }] })),
    stop: jest.fn(),
  };
  const bridge = new LocalToolBridge(server as unknown as MCPServer, {
    deniedTools: ['kubeview-mcp__kube_port_forward'],
  });

  expect(bridge.getRegisteredTools().map((tool) => tool.toolName)).toEqual([
    'kube_list',
    'kube_diagnose',
  ]);
  for (const name of ['kube_pod_exec', 'kube_port_forward']) {
    await expect(bridge.callTool(`kubeview-mcp__${name}`, {})).rejects.toThrow('disabled');
  }
  expect(server.executeTool).not.toHaveBeenCalled();
  await expect(bridge.callTool('kubeview-mcp__kube_list', { context: 'dev' })).resolves.toEqual({
    items: [{ name: 'example' }],
  });
  expect(server.executeTool).toHaveBeenCalledWith('kube_list', { context: 'dev' });
  await bridge.close();
  expect(server.stop).toHaveBeenCalledTimes(1);
});
