import { ForbiddenException, HttpException } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { McpController } from './mcp.controller';
import { McpArgumentError, type McpToolRoute } from './mcp-tool.registry';

const createTool: McpToolRoute = {
  name: 'create_widget',
  description: 'New widget',
  inputSchema: { type: 'object' },
  method: 'POST',
  path: 'widgets',
  readOnly: false,
};

function setup(call = vi.fn()) {
  const registry = { list: () => [createTool], get: (name: string) => (name === createTool.name ? createTool : undefined), call };
  const config = { get: () => '3.10.0' };
  const controller = new McpController(registry as never, config as never);
  const reply = { status: vi.fn() } as unknown as FastifyReply;
  const request = { headers: {}, host: 'books.example.com' } as unknown as FastifyRequest;
  const send = (body: unknown, req: FastifyRequest = request) => controller.handle(body, req, reply);
  return { send, reply, call };
}

describe('McpController', () => {
  it('negotiates a supported protocol version and falls back to the newest for an unknown one', async () => {
    const { send } = setup();

    await expect(send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).resolves.toMatchObject({
      id: 1,
      result: { protocolVersion: '2025-06-18', serverInfo: { name: 'bookorbit', version: '3.10.0' }, capabilities: { tools: {} } },
    });
    await expect(send({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } })).resolves.toMatchObject({
      result: { protocolVersion: '2025-11-25' },
    });
  });

  it('lists tools with their schema and read-only hint', async () => {
    const { send } = setup();

    await expect(send({ jsonrpc: '2.0', id: 'a', method: 'tools/list' })).resolves.toEqual({
      jsonrpc: '2.0',
      id: 'a',
      result: {
        tools: [{ name: 'create_widget', description: 'New widget', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false } }],
      },
    });
  });

  it('answers a notification with 202 and no body', async () => {
    const { send, reply } = setup();

    await expect(send({ jsonrpc: '2.0', method: 'notifications/initialized' })).resolves.toBeUndefined();
    expect(reply.status).toHaveBeenCalledWith(202);
  });

  it('rejects a batch or a malformed message with 400', async () => {
    const { send, reply } = setup();

    await expect(send([{ jsonrpc: '2.0', id: 1, method: 'ping' }])).resolves.toMatchObject({ id: null, error: { code: -32600 } });
    await expect(send({ id: 1, method: 'ping' })).resolves.toMatchObject({ error: { code: -32600 } });
    expect(reply.status).toHaveBeenCalledWith(400);
  });

  it('reports unknown methods and unknown tools as JSON-RPC errors', async () => {
    const { send } = setup();

    await expect(send({ jsonrpc: '2.0', id: 1, method: 'resources/list' })).resolves.toMatchObject({ error: { code: -32601 } });
    await expect(send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'nope' } })).resolves.toMatchObject({
      error: { code: -32602 },
    });
  });

  it('returns a route refusal as a tool error carrying the response body', async () => {
    const call = vi.fn().mockResolvedValue({ statusCode: 403, body: { errorCode: 'API_KEY_READ_ONLY' } });
    const { send } = setup(call);

    await expect(
      send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_widget', arguments: { title: 'Dune' } } }),
    ).resolves.toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: '{"errorCode":"API_KEY_READ_ONLY"}' }], isError: true },
    });
    expect(call).toHaveBeenCalledWith(createTool, { title: 'Dune' }, expect.anything());
  });

  it('turns a missing path argument into a tool error', async () => {
    const { send } = setup(vi.fn().mockRejectedValue(new McpArgumentError('Missing required argument "id"')));

    await expect(send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_widget' } })).resolves.toMatchObject({
      result: { content: [{ text: 'Missing required argument "id"' }], isError: true },
    });
  });

  it('refuses a request from a foreign origin but accepts its own', async () => {
    const { send } = setup();
    const from = (origin: string) => ({ headers: { origin }, host: 'books.example.com' }) as unknown as FastifyRequest;

    await expect(send({ jsonrpc: '2.0', id: 1, method: 'ping' }, from('https://evil.example'))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(send({ jsonrpc: '2.0', id: 1, method: 'ping' }, from('https://books.example.com'))).resolves.toMatchObject({ result: {} });
  });

  it('refuses to open a server-sent event stream', () => {
    const controller = new McpController({} as never, {} as never);

    expect(() => controller.openStream()).toThrow(HttpException);
  });
});
