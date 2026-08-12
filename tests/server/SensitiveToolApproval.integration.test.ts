import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { URL } from 'node:url';
import { sensitiveToolApprovalGuard } from '../../src/security/SensitiveToolApproval.js';
import { MCPServer } from '../../src/server/MCPServer.js';

function createGuardedHandler(onExecute: jest.Mock) {
  return createMcpHandler(() => {
    const server = new MCPServer({
      skipTransportErrorHandling: true,
      skipGracefulShutdown: true,
    });
    server.registerTool(
      {
        name: 'kube_pod_exec',
        description: 'Test guarded exec',
        inputSchema: { type: 'object' },
      },
      (params, context) =>
        sensitiveToolApprovalGuard.authorizeAndExecute(
          'kube_pod_exec',
          params,
          context,
          async () => {
            onExecute(params);
            return { content: [{ type: 'text', text: 'executed' }] };
          },
        ),
    );
    return server.getServer();
  });
}

function transportFor(handler: ReturnType<typeof createGuardedHandler>) {
  return new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
    fetch: (url, init) => handler.fetch(new globalThis.Request(url, init)),
  });
}

function registerGuardedExec(server: MCPServer, onExecute: jest.Mock) {
  server.registerTool(
    {
      name: 'kube_pod_exec',
      description: 'Test guarded exec',
      inputSchema: { type: 'object' },
    },
    (params, context) =>
      sensitiveToolApprovalGuard.authorizeAndExecute('kube_pod_exec', params, context, async () => {
        onExecute(params);
        return { content: [{ type: 'text', text: 'executed' }] };
      }),
  );
}

describe('sensitive tool approval MCP integration', () => {
  it('executes after an approved modern multi-round-trip elicitation', async () => {
    const onExecute = jest.fn();
    const handler = createGuardedHandler(onExecute);
    const client = new Client(
      { name: 'approval-test', version: '1.0.0' },
      {
        capabilities: { elicitation: { form: {} } },
        versionNegotiation: { mode: { pin: '2026-07-28' } },
      },
    );
    const elicitation = jest.fn().mockResolvedValue({
      action: 'accept',
      content: { approved: true },
    });
    client.setRequestHandler('elicitation/create', elicitation);

    try {
      await client.connect(transportFor(handler));
      const result = await client.callTool({
        name: 'kube_pod_exec',
        arguments: { namespace: 'ops', podName: 'api-0', args: ['/bin/id'] },
      });

      expect(result.isError).not.toBe(true);
      expect(elicitation).toHaveBeenCalledTimes(1);
      expect(onExecute).toHaveBeenCalledTimes(1);
      expect(onExecute).toHaveBeenCalledWith({
        namespace: 'ops',
        podName: 'api-0',
        args: ['/bin/id'],
      });
    } finally {
      await client.close();
      await handler.close();
    }
  });

  it('uses the SDK legacy shim for a 2025 client', async () => {
    const onExecute = jest.fn();
    const server = new MCPServer({
      skipTransportErrorHandling: true,
      skipGracefulShutdown: true,
    });
    registerGuardedExec(server, onExecute);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: 'legacy-approval-test', version: '1.0.0' },
      { capabilities: { elicitation: {} } },
    );
    client.setRequestHandler('elicitation/create', async () => ({
      action: 'accept',
      content: { approved: true },
    }));

    try {
      await server.getServer().connect(serverTransport);
      await client.connect(clientTransport);
      expect(client.getProtocolEra()).toBe('legacy');
      const result = await client.callTool({
        name: 'kube_pod_exec',
        arguments: { podName: 'api-0', command: 'id' },
      });

      expect(result.isError).not.toBe(true);
      expect(onExecute).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
      await server.stop();
    }
  });

  it('fails closed when a modern client does not advertise elicitation', async () => {
    const onExecute = jest.fn();
    const handler = createGuardedHandler(onExecute);
    const client = new Client(
      { name: 'no-approval-ui-test', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );

    try {
      await client.connect(transportFor(handler));
      await expect(
        client.callTool({
          name: 'kube_pod_exec',
          arguments: { podName: 'api-0', command: 'id' },
        }),
      ).rejects.toThrow();
      expect(onExecute).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await handler.close();
    }
  });
});
