import { Controller, Get, Post, Sse } from '@nestjs/common';
import { MetadataScanner, Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';

import { KeyReadSafe } from '../../common/decorators/api-key-policy.decorator';
import { McpTool } from '../../common/decorators/mcp-tool.decorator';
import { buildUrl, McpArgumentError, McpToolRegistry, parseEventStream, toQuery } from './mcp-tool.registry';

const schema = { type: 'object' as const };

@Controller('widgets')
class WidgetController {
  @Get(':id')
  @McpTool({ name: 'get_widget', description: 'One widget', inputSchema: schema })
  getOne() {}

  @Post()
  @McpTool({ name: 'create_widget', description: 'New widget', inputSchema: schema })
  create() {}

  @Post('search')
  @KeyReadSafe()
  @McpTool({ name: 'search_widgets', description: 'Search', inputSchema: schema })
  search() {}

  @Sse('stream')
  @McpTool({ name: 'stream_widgets', description: 'Stream', inputSchema: schema })
  stream() {}

  @Get()
  untagged() {}
}

@Controller('gadgets')
class DuplicateController {
  @Get()
  @McpTool({ name: 'get_widget', description: 'Clash', inputSchema: schema })
  clash() {}
}

function createRegistry(controllers: unknown[], inject = vi.fn()) {
  const discovery = { getControllers: () => controllers.map((metatype) => ({ metatype })) };
  const appConfig = { getGlobalPrefix: () => 'api/v1' };
  const adapterHost = { httpAdapter: { getInstance: () => ({ inject }) } };
  const registry = new McpToolRegistry(discovery as never, new MetadataScanner(), new Reflector(), appConfig as never, adapterHost as never);
  registry.onModuleInit();
  return registry;
}

describe('McpToolRegistry', () => {
  it('registers only tagged routes, with their method, full path and read-only status', () => {
    const tools = createRegistry([WidgetController]).list();

    expect(tools.map(({ name, method, path, readOnly }) => ({ name, method, path, readOnly }))).toEqual([
      { name: 'get_widget', method: 'GET', path: 'widgets/:id', readOnly: true },
      { name: 'create_widget', method: 'POST', path: 'widgets', readOnly: false },
      { name: 'search_widgets', method: 'POST', path: 'widgets/search', readOnly: true },
      { name: 'stream_widgets', method: 'GET', path: 'widgets/stream', readOnly: true },
    ]);
  });

  it('refuses two tools with the same name', () => {
    expect(() => createRegistry([WidgetController, DuplicateController])).toThrow('Duplicate MCP tool name "get_widget"');
  });

  it('replays a GET as the caller, with path arguments in the URL and the rest in the query', async () => {
    const inject = vi.fn().mockResolvedValue({ statusCode: 200, headers: { 'content-type': 'application/json; charset=utf-8' }, body: '{"id":7}' });
    const registry = createRegistry([WidgetController], inject);
    const request = {
      ip: '10.0.0.9',
      headers: { authorization: 'Bearer bok_x', cookie: 'access_token=session', 'accept-encoding': 'gzip' },
    } as unknown as FastifyRequest;

    const result = await registry.call(registry.get('get_widget')!, { id: 7, tags: ['a', 'b'], full: true }, request);

    expect(result).toEqual({ statusCode: 200, body: { id: 7 } });
    expect(inject).toHaveBeenCalledWith({
      method: 'GET',
      url: '/api/v1/widgets/7',
      headers: { authorization: 'Bearer bok_x' },
      remoteAddress: '10.0.0.9',
      query: { tags: 'a,b', full: 'true' },
    });
  });

  it('sends the arguments of a write as its JSON body', async () => {
    const inject = vi
      .fn()
      .mockResolvedValue({ statusCode: 403, headers: { 'content-type': 'application/json' }, body: '{"errorCode":"API_KEY_READ_ONLY"}' });
    const registry = createRegistry([WidgetController], inject);
    const request = { ip: '10.0.0.9', headers: { 'x-api-key': 'bok_y' } } as unknown as FastifyRequest;

    const result = await registry.call(registry.get('create_widget')!, { title: 'Dune' }, request);

    expect(result).toEqual({ statusCode: 403, body: { errorCode: 'API_KEY_READ_ONLY' } });
    expect(inject).toHaveBeenCalledWith(expect.objectContaining({ method: 'POST', url: '/api/v1/widgets', payload: { title: 'Dune' } }));
  });
});

describe('buildUrl', () => {
  it('encodes path arguments and leaves the others', () => {
    expect(buildUrl('/api/v1/', 'books/:id/notes', { id: 'a/b', page: 2 })).toEqual({ url: '/api/v1/books/a%2Fb/notes', rest: { page: 2 } });
  });

  it('rejects a missing path argument', () => {
    expect(() => buildUrl('api/v1', 'books/:id', {})).toThrow(McpArgumentError);
  });
});

describe('toQuery', () => {
  it('drops empty values and stringifies the rest', () => {
    expect(toQuery({ a: undefined, b: null, c: 0, d: ['x', 1], e: { f: 1 } })).toEqual({ c: '0', d: 'x,1', e: '{"f":1}' });
  });
});

describe('parseEventStream', () => {
  it('keeps named and unnamed events, parsing JSON data and keeping text', () => {
    const body = 'event: status\ndata: {"key":"google"}\n\ndata: {"title":"Dune"}\n\n: comment\n\ndata: plain\ndata: text\n\n';

    expect(parseEventStream(body)).toEqual([{ event: 'status', data: { key: 'google' } }, { data: { title: 'Dune' } }, { data: 'plain\ntext' }]);
  });
});
