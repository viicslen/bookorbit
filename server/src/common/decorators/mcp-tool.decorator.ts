import { SetMetadata } from '@nestjs/common';

export const MCP_TOOL_KEY = 'mcp:tool';

export interface McpToolOptions {
  /** Unique across the server, in snake_case, as agents see it in `tools/list`. */
  name: string;
  description: string;
  /**
   * JSON Schema for the tool's arguments. A property named like a `:param` in the route path fills
   * that segment; the rest become the query string of a GET or the JSON body of anything else.
   */
  inputSchema: { type: 'object'; properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
}

/**
 * Exposes this route as a tool on the MCP endpoint. A call runs the route itself, as the caller and
 * through every guard, pipe and interceptor, so the tool can never do more than the route allows.
 */
export const McpTool = (options: McpToolOptions) => SetMetadata(MCP_TOOL_KEY, options);
