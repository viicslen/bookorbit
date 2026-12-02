import { Body, Controller, ForbiddenException, Get, HttpException, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { KeyReadSafe } from '../../common/decorators/api-key-policy.decorator';
import { McpArgumentError, McpToolRegistry } from './mcp-tool.registry';

export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

const PARSE_OR_SHAPE_ERROR = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

/**
 * Model Context Protocol over Streamable HTTP, stateless: every POST carries one JSON-RPC message
 * and gets one JSON answer, so no session is kept and any replica can serve any call.
 */
@Controller('mcp')
export class McpController {
  constructor(
    private readonly registry: McpToolRegistry,
    private readonly config: ConfigService,
  ) {}

  /** Read-safe itself because it only dispatches; each tool call meets its own route's key policy. */
  @Post()
  @KeyReadSafe()
  async handle(@Body() body: unknown, @Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    assertSameOrigin(request);
    if (!isJsonRpcRequest(body)) {
      reply.status(HttpStatus.BAD_REQUEST);
      return rpcError(null, PARSE_OR_SHAPE_ERROR, 'Expected a single JSON-RPC 2.0 request');
    }
    if (body.id === undefined) {
      reply.status(HttpStatus.ACCEPTED);
      return;
    }
    reply.status(HttpStatus.OK);
    return this.dispatch(body, request);
  }

  /** No server-initiated stream: this endpoint answers each request in its own response. */
  @Get()
  openStream() {
    throw new HttpException('This MCP endpoint does not offer a server-sent event stream', HttpStatus.METHOD_NOT_ALLOWED);
  }

  private async dispatch(message: JsonRpcRequest, request: FastifyRequest) {
    const id = message.id ?? null;
    const params = message.params ?? {};
    switch (message.method) {
      case 'initialize': {
        const requested = params.protocolVersion;
        const protocolVersion = MCP_PROTOCOL_VERSIONS.find((version) => version === requested) ?? MCP_PROTOCOL_VERSIONS[0];
        return rpcResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'bookorbit', version: this.config.get<string>('app.version') ?? 'Local build' },
        });
      }
      case 'ping':
        return rpcResult(id, {});
      case 'tools/list':
        return rpcResult(id, {
          tools: this.registry.list().map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            annotations: { readOnlyHint: tool.readOnly },
          })),
        });
      case 'tools/call':
        return this.callTool(id, params, request);
      default:
        return rpcError(id, METHOD_NOT_FOUND, `Unknown method "${message.method}"`);
    }
  }

  private async callTool(id: JsonRpcId, params: Record<string, unknown>, request: FastifyRequest) {
    const tool = typeof params.name === 'string' ? this.registry.get(params.name) : undefined;
    if (!tool) return rpcError(id, INVALID_PARAMS, `Unknown tool "${String(params.name)}"`);
    const args = params.arguments ?? {};
    if (typeof args !== 'object' || Array.isArray(args)) return rpcError(id, INVALID_PARAMS, 'Tool arguments must be an object');
    try {
      const { statusCode, body } = await this.registry.call(tool, args as Record<string, unknown>, request);
      const text = typeof body === 'string' ? body || `HTTP ${statusCode}` : JSON.stringify(body);
      return rpcResult(id, { content: [{ type: 'text', text }], isError: statusCode >= 400 });
    } catch (error) {
      if (error instanceof McpArgumentError) return rpcResult(id, { content: [{ type: 'text', text: error.message }], isError: true });
      throw error;
    }
  }
}

/** Browsers send Origin; refusing a foreign one stops DNS-rebinding pages from driving the endpoint. */
function assertSameOrigin(request: FastifyRequest) {
  const origin = request.headers.origin;
  if (!origin) return;
  const host = URL.canParse(origin) ? new URL(origin).host : null;
  if (host !== request.host) throw new ForbiddenException('Cross-origin MCP requests are not allowed');
}

function isJsonRpcRequest(body: unknown): body is JsonRpcRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const message = body as Partial<JsonRpcRequest>;
  const paramsOk = message.params === undefined || (typeof message.params === 'object' && message.params !== null && !Array.isArray(message.params));
  return message.jsonrpc === '2.0' && typeof message.method === 'string' && paramsOk;
}

function rpcResult(id: JsonRpcId, result: unknown) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id: JsonRpcId, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}
