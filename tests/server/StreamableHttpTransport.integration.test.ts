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
      const server = new MCPServer({
        skipTransportErrorHandling: true,
        skipGracefulShutdown: true,
        toolListCacheHint: { ttlMs: 300_000, cacheScope: 'public' },
      });
      server.registerTool(
        {
          name: 'probe',
          inputSchema: { type: 'object', additionalProperties: false },
          outputSchema: {
            type: 'object',
            properties: { ok: { type: 'boolean' } },
            required: ['ok'],
            additionalProperties: false,
          },
        },
        async () => ({ ok: true }),
      );
      server.registerTool(
        {
          name: 'bad_output',
          inputSchema: { type: 'object', additionalProperties: false },
          outputSchema: {
            type: 'object',
            properties: { ok: { type: 'boolean' } },
            required: ['ok'],
          },
        },
        async () => ({ ok: 'not-a-boolean' }),
      );
      server.registerTool(
        { name: 'failing_operation', inputSchema: { type: 'object', additionalProperties: false } },
        async () => {
          throw new Error('cluster API unavailable');
        },
      );
      server.registerTool(
        {
          name: 'string_output',
          inputSchema: { type: 'object', additionalProperties: false },
          outputSchema: { type: 'string' } as any,
        },
        async () => 'ready',
      );
      return server.getServer();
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
      expect(client.getServerCapabilities()?.logging).toBeUndefined();

      const listResult = await client.listTools(undefined, { cacheMode: 'bypass' });
      expect(listResult.tools.map((tool) => tool.name)).toEqual([
        'probe',
        'bad_output',
        'failing_operation',
        'string_output',
      ]);
      expect(listResult.ttlMs).toBe(300_000);
      expect(listResult.cacheScope).toBe('public');

      const callResult = await client.callTool({
        name: 'probe',
        arguments: {},
      });
      expect(callResult.structuredContent).toEqual({ ok: true });
      expect(JSON.parse((callResult.content[0] as any).text)).toEqual({ ok: true });

      const invalid = await client.callTool({ name: 'probe', arguments: { unexpected: true } });
      expect(invalid.isError).toBe(true);
      expect(JSON.stringify(invalid.structuredContent)).toContain('Invalid arguments');

      const invalidOutput = await client.callTool({ name: 'bad_output', arguments: {} });
      expect(invalidOutput.isError).toBe(true);
      expect(JSON.stringify(invalidOutput.structuredContent)).toContain('Invalid output');

      const executionFailure = await client.callTool({
        name: 'failing_operation',
        arguments: {},
      });
      expect(executionFailure.isError).toBe(true);
      expect(JSON.stringify(executionFailure.structuredContent)).toContain(
        'cluster API unavailable',
      );

      const stringOutput = await client.callTool({ name: 'string_output', arguments: {} });
      expect(stringOutput.structuredContent).toBe('ready');
      expect(stringOutput.content.some((item: any) => item.text === '"ready"')).toBe(true);

      const toolCallRequest = capturedRequests.find(
        (request) => request.headers.get('mcp-method') === 'tools/call',
      );
      expect(toolCallRequest).toBeDefined();
      expect(toolCallRequest?.headers.get('mcp-protocol-version')).toBe('2026-07-28');
      expect(toolCallRequest?.headers.get('mcp-name')).toBe('probe');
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
      () => {
        const server = new MCPServer({
          skipTransportErrorHandling: true,
          skipGracefulShutdown: true,
        });
        server.registerTool({ name: 'probe', inputSchema: { type: 'object' } }, async () => ({}));
        return server.getServer();
      },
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
    const handler = createMcpHandler(() => {
      const server = new MCPServer({
        skipTransportErrorHandling: true,
        skipGracefulShutdown: true,
      });
      server.registerTool({ name: 'probe', inputSchema: { type: 'object' } }, async () => ({}));
      return server.getServer();
    }, {});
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
      expect(await response.text()).toContain('probe');
    } finally {
      await handler.close();
    }
  });
});
