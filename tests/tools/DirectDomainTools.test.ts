import {
  createArgoCDTool,
  createArgoTool,
  createHelmTool,
  directDomainOperations,
  executeDomainTool,
} from '../../src/tools/DirectDomainTools.js';

describe('direct domain tools', () => {
  it('publishes the consolidated discriminators', () => {
    const operations = (tool: ReturnType<typeof createHelmTool>) =>
      (tool.inputSchema.properties?.operation as any).enum;
    expect(operations(createHelmTool())).toEqual(['list', 'get', 'debug']);
    expect(operations(createArgoTool({ workflows: true, cronWorkflows: true }))).toEqual([
      'list',
      'get',
      'logs',
      'cron_list',
    ]);
    expect(operations(createArgoCDTool())).toEqual([
      'list',
      'get',
      'resources',
      'logs',
      'history',
      'status',
    ]);
    expect(createHelmTool().inputSchema.oneOf).toHaveLength(3);
  });

  it('maps a public operation to its internal capability and unwraps structured results', async () => {
    const internal = {
      executeTool: jest.fn().mockResolvedValue({
        content: [{ type: 'text', text: '{"items":[]}' }],
        structuredContent: { items: [] },
      }),
    } as any;
    await expect(
      executeDomainTool(internal, [...directDomainOperations.helm], {
        operation: 'list',
        arguments: { allNamespaces: true },
      }),
    ).resolves.toEqual({ operation: 'list', result: { items: [] } });
    expect(internal.executeTool).toHaveBeenCalledWith('helm_list', { allNamespaces: true });
  });

  it('forwards an Argo CD discriminator and propagates internal execution errors', async () => {
    const internal = {
      executeTool: jest
        .fn()
        .mockResolvedValueOnce({ app: 'demo' })
        .mockResolvedValueOnce({
          isError: true,
          content: [{ type: 'text', text: 'application unavailable' }],
        }),
    } as any;
    await executeDomainTool(internal, [...directDomainOperations.argocd], {
      operation: 'status',
      arguments: { appName: 'demo' },
    });
    expect(internal.executeTool).toHaveBeenCalledWith('argocd_app', {
      appName: 'demo',
      operation: 'status',
    });
    await expect(
      executeDomainTool(internal, [...directDomainOperations.argocd], {
        operation: 'get',
        arguments: { appName: 'demo' },
      }),
    ).rejects.toThrow('application unavailable');
  });
});
