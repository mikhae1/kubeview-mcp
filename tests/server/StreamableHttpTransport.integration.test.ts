import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { URL } from 'node:url';
import { MCPServer } from '../../src/server/MCPServer.js';

type WebRequest = InstanceType<typeof globalThis.Request>;

describe('MCP 2026-07-28 Streamable HTTP integration', () => {
  it('negotiates the modern era and sends self-describing stateless requests', async () => {
    const capturedRequests: WebRequest[] = [];
    let factoryCalls = 0;
    const handler = createMcpHandler(() => {
      factoryCalls += 1;
      return new MCPServer({
        skipTransportErrorHandling: true,
        skipGracefulShutdown: true,
      }).getServer();
    });
    const transport = new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
      fetch: async (url, init) => {
        const request = new globalThis.Request(url, init);
        capturedRequests.push(request.clone());
        return handler.fetch(request);
      },
    });
    const client = new Client(
      { name: 'integration-test', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );

    try {
      await client.connect(transport);
      expect(client.getProtocolEra()).toBe('modern');

      const listResult = await client.listTools(undefined, { cacheMode: 'bypass' });
      expect(listResult.tools.some((tool) => tool.name === 'plan_step')).toBe(true);
      expect(listResult.ttlMs).toBe(0);
      expect(listResult.cacheScope).toBe('private');

      await client.callTool({
        name: 'plan_step',
        arguments: {
          step: 'Validate stateless transport',
          nextStepNeeded: false,
          stepNumber: 1,
          totalSteps: 1,
        },
      });

      const toolCallRequest = capturedRequests.find(
        (request) => request.headers.get('mcp-method') === 'tools/call',
      );
      expect(toolCallRequest).toBeDefined();
      expect(toolCallRequest?.headers.get('mcp-protocol-version')).toBe('2026-07-28');
      expect(toolCallRequest?.headers.get('mcp-name')).toBe('plan_step');
      expect(toolCallRequest?.headers.get('mcp-session-id')).toBeNull();

      const body = (await toolCallRequest?.json()) as any;
      expect(body.params._meta['io.modelcontextprotocol/protocolVersion']).toBe('2026-07-28');
      expect(body.params._meta['io.modelcontextprotocol/clientInfo']).toEqual({
        name: 'integration-test',
        version: '1.0.0',
      });
      expect(factoryCalls).toBeGreaterThanOrEqual(3);
    } finally {
      await client.close();
      await handler.close();
    }
  });

  it('rejects a modern request when Mcp-Method does not match the body', async () => {
    const handler = createMcpHandler(
      () =>
        new MCPServer({
          skipTransportErrorHandling: true,
          skipGracefulShutdown: true,
        }).getServer(),
      { legacy: 'reject' },
    );
    const body = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'integration-test', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    };

    try {
      const response = await handler.fetch(
        new globalThis.Request('http://test.local/mcp', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': '2026-07-28',
            'mcp-method': 'resources/list',
          },
          body: JSON.stringify(body),
        }),
      );

      expect(response.status).toBe(400);
      const payload = (await response.json()) as any;
      expect(payload.error.code).toBe(-32020);
    } finally {
      await handler.close();
    }
  });

  it('keeps a stateless fallback for 2025-era HTTP clients', async () => {
    const handler = createMcpHandler(
      () =>
        new MCPServer({
          skipTransportErrorHandling: true,
          skipGracefulShutdown: true,
        }).getServer(),
      {},
    );
    const body = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };

    try {
      const response = await handler.fetch(
        new globalThis.Request('http://test.local/mcp', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify(body),
        }),
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('mcp-session-id')).toBeNull();
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      expect(await response.text()).toContain('plan_step');
    } finally {
      await handler.close();
    }
  });
});
