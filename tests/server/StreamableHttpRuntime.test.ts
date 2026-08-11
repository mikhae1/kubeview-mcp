import { Readable } from 'node:stream';
import type { MCPServer } from '../../src/server/MCPServer.js';
import { StreamableHttpRuntime } from '../../src/server/StreamableHttpRuntime.js';

function createRequest(
  method: string,
  headers: Record<string, string> = {},
  url = '/mcp',
): Readable & { method: string; url: string; headers: Record<string, string> } {
  const stream = Readable.from([]) as Readable & {
    method: string;
    url: string;
    headers: Record<string, string>;
  };
  stream.method = method;
  stream.url = url;
  stream.headers = headers;
  return stream;
}

class MockServerResponse {
  public statusCode = 200;
  public headersSent = false;
  public body = '';
  private readonly headers = new Map<string, string>();

  setHeader(name: string, value: string): void {
    this.headers.set(name.toLowerCase(), value);
  }

  end(chunk?: string): void {
    this.headersSent = true;
    if (chunk) this.body += chunk;
  }
}

class MockHttpServer {
  private readonly listeners = new Map<string, Set<(...args: any[]) => void>>();

  once(event: string, handler: (...args: any[]) => void): this {
    const wrapped = (...args: any[]) => {
      this.off(event, wrapped);
      handler(...args);
    };
    return this.on(event, wrapped);
  }

  on(event: string, handler: (...args: any[]) => void): this {
    const handlers = this.listeners.get(event) ?? new Set();
    handlers.add(handler);
    this.listeners.set(event, handlers);
    return this;
  }

  off(event: string, handler: (...args: any[]) => void): this {
    this.listeners.get(event)?.delete(handler);
    return this;
  }

  listen(): this {
    this.emit('listening');
    return this;
  }

  close(callback?: (error?: Error) => void): this {
    callback?.();
    return this;
  }

  address(): { address: string; port: number } {
    return { address: '127.0.0.1', port: 43127 };
  }

  private emit(event: string, ...args: any[]): void {
    for (const handler of this.listeners.get(event) ?? []) handler(...args);
  }
}

describe('StreamableHttpRuntime', () => {
  it('starts and reports the bound HTTP endpoint', async () => {
    const appServer = {
      getLogger: jest.fn(() => ({ info: jest.fn(), error: jest.fn() })),
      logStartupBegin: jest.fn(),
      logStartupSuccess: jest.fn(),
      stop: jest.fn(async () => undefined),
    };
    const httpServer = new MockHttpServer();
    const runtime = new StreamableHttpRuntime(
      {
        host: '127.0.0.1',
        port: 0,
        path: '/mcp',
        jsonResponse: false,
        allowedHosts: ['127.0.0.1'],
      },
      {
        createAppServer: async () => appServer as any,
        createHttpServer: () => httpServer as any,
      },
    );

    await runtime.start();

    expect(runtime.getAddress()).toEqual({ host: '127.0.0.1', port: 43127, path: '/mcp' });
    expect(appServer.logStartupBegin).toHaveBeenCalledTimes(1);
    expect(appServer.logStartupSuccess).toHaveBeenCalledTimes(1);

    await runtime.stop();
    expect(appServer.stop).toHaveBeenCalledTimes(1);
  });

  it('rejects requests outside the configured path, host, or origin', async () => {
    const runtime = new StreamableHttpRuntime(
      {
        host: '127.0.0.1',
        port: 3000,
        path: '/mcp',
        jsonResponse: false,
        allowedHosts: ['127.0.0.1'],
        allowedOrigins: ['https://allowed.example'],
      },
      { createAppServer: async () => ({}) as MCPServer },
    );

    const wrongPathResponse = new MockServerResponse();
    await runtime.handleNodeRequest(
      createRequest('GET', { host: '127.0.0.1' }, '/wrong') as any,
      wrongPathResponse as any,
    );
    expect(wrongPathResponse.statusCode).toBe(404);

    const wrongHostResponse = new MockServerResponse();
    await runtime.handleNodeRequest(
      createRequest('GET', { host: 'evil.example' }) as any,
      wrongHostResponse as any,
    );
    expect(wrongHostResponse.statusCode).toBe(403);

    const wrongOriginResponse = new MockServerResponse();
    await runtime.handleNodeRequest(
      createRequest('GET', {
        host: '127.0.0.1',
        origin: 'https://evil.example',
      }) as any,
      wrongOriginResponse as any,
    );
    expect(wrongOriginResponse.statusCode).toBe(403);
  });
});
