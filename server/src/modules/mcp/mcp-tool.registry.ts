import { Injectable, Logger, OnModuleInit, RequestMethod } from '@nestjs/common';
import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { ApplicationConfig, DiscoveryService, HttpAdapterHost, MetadataScanner, Reflector } from '@nestjs/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import { KEY_READ_SAFE_KEY } from '../../common/decorators/api-key-policy.decorator';
import { MCP_TOOL_KEY, type McpToolOptions } from '../../common/decorators/mcp-tool.decorator';

export interface McpToolRoute extends McpToolOptions {
  method: string;
  path: string;
  readOnly: boolean;
}

export interface McpToolResult {
  statusCode: number;
  body: unknown;
}

/** Credentials are the only request state a tool call carries over; cookies stay behind. */
const FORWARDED_HEADERS = ['authorization', 'x-api-key', 'accept-language', 'user-agent', 'x-request-id'] as const;

@Injectable()
export class McpToolRegistry implements OnModuleInit {
  private readonly logger = new Logger(McpToolRegistry.name);
  private readonly tools = new Map<string, McpToolRoute>();

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
    private readonly reflector: Reflector,
    private readonly appConfig: ApplicationConfig,
    private readonly adapterHost: HttpAdapterHost,
  ) {}

  onModuleInit() {
    for (const wrapper of this.discovery.getControllers()) {
      const controller = wrapper.metatype as (new (...args: unknown[]) => unknown) | undefined;
      if (!controller) continue;
      const base = firstPath(Reflect.getMetadata(PATH_METADATA, controller));
      for (const methodName of this.scanner.getAllMethodNames(controller.prototype)) {
        const handler = (controller.prototype as Record<string, unknown>)[methodName] as (...args: unknown[]) => unknown;
        const options = this.reflector.get<McpToolOptions | undefined>(MCP_TOOL_KEY, handler);
        if (!options) continue;
        if (this.tools.has(options.name)) throw new Error(`Duplicate MCP tool name "${options.name}" on ${controller.name}.${methodName}`);
        const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod];
        const path = [base, firstPath(Reflect.getMetadata(PATH_METADATA, handler))].filter(Boolean).join('/');
        const readOnly = method === 'GET' || this.reflector.get<boolean>(KEY_READ_SAFE_KEY, handler) === true;
        this.tools.set(options.name, { ...options, method, path, readOnly });
      }
    }
    this.logger.log(`[mcp-tools] [end] count=${this.tools.size} - MCP tools registered`);
  }

  list(): McpToolRoute[] {
    return [...this.tools.values()];
  }

  get(name: string): McpToolRoute | undefined {
    return this.tools.get(name);
  }

  /** Replays the call against the tool's own route, so authorization is decided exactly as for a direct request. */
  async call(tool: McpToolRoute, args: Record<string, unknown>, request: FastifyRequest): Promise<McpToolResult> {
    const { url, rest } = buildUrl(this.appConfig.getGlobalPrefix(), tool.path, args);
    const headers: Record<string, string> = {};
    for (const name of FORWARDED_HEADERS) {
      const value = request.headers[name];
      if (typeof value === 'string') headers[name] = value;
    }
    const isGet = tool.method === 'GET';
    const fastify = this.adapterHost.httpAdapter.getInstance<FastifyInstance>();
    const response = await fastify.inject({
      method: tool.method as 'GET',
      url,
      headers,
      remoteAddress: request.ip,
      ...(isGet ? { query: toQuery(rest) } : { payload: rest }),
    });
    return { statusCode: response.statusCode, body: parseBody(response.headers['content-type'], response.body) };
  }
}

function firstPath(value: unknown): string {
  const path = Array.isArray(value) ? value[0] : value;
  return typeof path === 'string' ? path.replace(/^\/+|\/+$/g, '') : '';
}

export class McpArgumentError extends Error {}

export function buildUrl(prefix: string, path: string, args: Record<string, unknown>): { url: string; rest: Record<string, unknown> } {
  const rest = { ...args };
  const filled = path.replace(/:(\w+)/g, (_match, key: string) => {
    const value = rest[key];
    if (value === undefined || value === null || value === '') throw new McpArgumentError(`Missing required argument "${key}"`);
    delete rest[key];
    return encodeURIComponent(String(value as string | number));
  });
  return { url: '/' + [prefix.replace(/^\/+|\/+$/g, ''), filled].filter(Boolean).join('/'), rest };
}

/** Lists go out comma-separated, the form the query DTOs already split. */
export function toQuery(args: Record<string, unknown>): Record<string, string> {
  const query: Record<string, string> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    query[key] = Array.isArray(value)
      ? value.map(String).join(',')
      : typeof value === 'object'
        ? JSON.stringify(value)
        : String(value as string | number | boolean);
  }
  return query;
}

export function parseBody(contentType: string | string[] | number | undefined, body: string): unknown {
  const type = typeof contentType === 'string' ? contentType : '';
  if (type.startsWith('text/event-stream')) return parseEventStream(body);
  return type.includes('json') && body ? parseJsonOrText(body) : body;
}

function parseJsonOrText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** An SSE route answers an injected request with the whole stream once it completes. */
export function parseEventStream(body: string): Array<{ event?: string; data: unknown }> {
  const events: Array<{ event?: string; data: unknown }> = [];
  for (const block of body.split(/\r?\n\r?\n/)) {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (!data.length) continue;
    const parsed = parseJsonOrText(data.join('\n'));
    events.push(event ? { event, data: parsed } : { data: parsed });
  }
  return events;
}
