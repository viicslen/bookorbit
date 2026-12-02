import { randomUUID } from 'crypto';

import { hash } from 'bcryptjs';
import { and, eq } from 'drizzle-orm';
import { AuditAction, Permission, type CreatedApiKey } from '@bookorbit/types';

import * as schema from '../src/db/schema';
import { closeE2EContext, createE2EContext, type E2EContext } from './e2e/app-harness';

const PASSWORD = 'McpUser123';
let addressCounter = 0;

function nextAddress(): string {
  addressCounter += 1;
  return `10.78.0.${addressCounter}`;
}

interface ToolResult {
  content: Array<{ type: string; text: string }>;
  isError: boolean;
}

describe('MCP endpoint (e2e)', () => {
  let ctx: E2EContext;
  let rpcId = 0;

  async function createUser(permissions: Permission[]): Promise<{ id: number; token: string }> {
    const username = `mcp-user-${randomUUID().slice(0, 12)}`;
    const [user] = await ctx.db
      .insert(schema.users)
      .values({
        username,
        name: username,
        email: `${username}@example.com`,
        passwordHash: await hash(PASSWORD, 4),
        isDefaultPassword: false,
        provisioningMethod: 'local',
      })
      .returning({ id: schema.users.id });
    await ctx.db.insert(schema.userPermissions).values(permissions.map((permissionName) => ({ userId: user.id, permissionName })));
    const login = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username, password: PASSWORD },
      remoteAddress: nextAddress(),
    });
    expect(login.statusCode).toBe(200);
    return { id: user.id, token: (login.json() as { accessToken: string }).accessToken };
  }

  async function createKey(ownerToken: string, payload: Record<string, unknown>): Promise<CreatedApiKey> {
    const response = await ctx.app.inject({ method: 'POST', url: '/api/v1/api-keys', headers: { authorization: `Bearer ${ownerToken}` }, payload });
    expect(response.statusCode, response.body).toBe(201);
    return response.json() as CreatedApiKey;
  }

  function rpc(key: string | null, method: string, params?: Record<string, unknown>, headers: Record<string, string> = {}) {
    rpcId += 1;
    return ctx.app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      headers: { ...(key ? { 'x-api-key': key } : {}), ...headers },
      payload: { jsonrpc: '2.0', id: rpcId, method, ...(params ? { params } : {}) },
      remoteAddress: '10.78.1.1',
    });
  }

  async function callTool(key: string, name: string, args: Record<string, unknown>): Promise<{ result: ToolResult; body: unknown }> {
    const response = await rpc(key, 'tools/call', { name, arguments: args });
    expect(response.statusCode, response.body).toBe(200);
    const result = (response.json() as { result: ToolResult }).result;
    return { result, body: JSON.parse(result.content[0].text) as unknown };
  }

  beforeAll(async () => {
    ctx = await createE2EContext();
  });

  afterAll(async () => {
    await closeE2EContext(ctx);
  });

  it('refuses a call without a credential', async () => {
    expect((await rpc(null, 'tools/list')).statusCode).toBe(401);
  });

  it('initializes and lists the tagged routes as tools', async () => {
    const owner = await createUser([Permission.ApiKeys, Permission.BookRequestAccess]);
    const key = await createKey(owner.token, { name: 'Agent', access: 'write', permissions: [Permission.BookRequestAccess] });

    const init = await rpc(key.token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    expect(init.json()).toMatchObject({ result: { protocolVersion: '2025-06-18', serverInfo: { name: 'bookorbit' } } });

    const list = await rpc(key.token, 'tools/list');
    const tools = (list.json() as { result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> } }).result.tools;
    expect(Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations.readOnlyHint]))).toEqual({
      search_library: true,
      search_book_metadata: true,
      check_book_availability: false,
      create_book_request: false,
      list_book_requests: true,
      get_book_request: true,
      cancel_book_request: false,
    });
  });

  it('requests, finds and cancels a book as the key, recording the key and the caller address in the audit log', async () => {
    const owner = await createUser([Permission.ApiKeys, Permission.BookRequestAccess]);
    const key = await createKey(owner.token, { name: 'Requester', access: 'write', permissions: [Permission.BookRequestAccess] });
    const title = `Piranesi ${randomUUID().slice(0, 6)}`;

    const created = await callTool(key.token, 'create_book_request', { title, authors: ['Susanna Clarke'], mediaKind: 'ebook' });
    expect(created.result.isError, created.result.content[0].text).toBe(false);
    const requestId = (created.body as { request: { id: number } }).request.id;

    const listed = await callTool(key.token, 'list_book_requests', { q: title });
    expect(JSON.stringify(listed.body)).toContain(title);

    const fetched = await callTool(key.token, 'get_book_request', { id: requestId });
    expect(fetched.body).toMatchObject({ id: requestId, title });

    const cancelled = await callTool(key.token, 'cancel_book_request', { id: requestId });
    expect(cancelled.result.isError, cancelled.result.content[0].text).toBe(false);

    const audit = await ctx.db
      .select({ apiKeyId: schema.auditLog.apiKeyId, ip: schema.auditLog.ip })
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.userId, owner.id), eq(schema.auditLog.action, AuditAction.BookRequestCreate)));
    expect(audit).toEqual([{ apiKeyId: key.key.id, ip: '10.78.1.1' }]);
  });

  it('holds every tool to its own route: read-only keys cannot write, and keys need the route permission', async () => {
    const owner = await createUser([Permission.ApiKeys, Permission.BookRequestAccess]);
    const readOnly = await createKey(owner.token, { name: 'Reader', permissions: [Permission.BookRequestAccess] });
    const unpermitted = await createKey(owner.token, { name: 'Bare', access: 'write' });

    const read = await callTool(readOnly.token, 'list_book_requests', {});
    expect(read.result.isError).toBe(false);

    const write = await callTool(readOnly.token, 'create_book_request', { title: 'Dune', mediaKind: 'ebook' });
    expect(write.result.isError).toBe(true);
    expect(write.body).toMatchObject({ statusCode: 403, errorCode: 'API_KEY_READ_ONLY' });

    const denied = await callTool(unpermitted.token, 'create_book_request', { title: 'Dune', mediaKind: 'ebook' });
    expect(denied.result.isError).toBe(true);
    expect(denied.body).toMatchObject({ statusCode: 403 });
  });

  it('reports invalid arguments as a tool error from the route validation', async () => {
    const owner = await createUser([Permission.ApiKeys, Permission.BookRequestAccess]);
    const key = await createKey(owner.token, { name: 'Sloppy', access: 'write', permissions: [Permission.BookRequestAccess] });

    const invalid = await callTool(key.token, 'create_book_request', { title: 'Dune', mediaKind: 'scroll' });
    expect(invalid.result.isError).toBe(true);
    expect(invalid.body).toMatchObject({ statusCode: 400 });
  });

  it('refuses a cross-origin browser request', async () => {
    const owner = await createUser([Permission.ApiKeys]);
    const key = await createKey(owner.token, { name: 'Browser' });

    expect((await rpc(key.token, 'ping', undefined, { origin: 'https://evil.example' })).statusCode).toBe(403);
  });
});
