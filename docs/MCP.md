# MCP

BookOrbit serves the [Model Context Protocol](https://modelcontextprotocol.io) at `/api/v1/mcp`, so an AI agent can search the library and request books as one of its users. It speaks Streamable HTTP without sessions: each POST carries one JSON-RPC message and gets one JSON answer.

## Connecting an agent

The endpoint takes the same credentials as the rest of the API. Create an [API key](API_KEYS.md) for the agent and send it in the `Authorization` or `X-Api-Key` header. Grant it **Read and write** access and the **Book requests** permission to let it request books; a read-only key can still search and list.

```bash
claude mcp add --transport http bookorbit https://books.example.com/api/v1/mcp \
  --header "Authorization: Bearer $BOOKORBIT_API_KEY"
```

## Tools

| Tool                      | What it does                                                         | Route                              |
| ------------------------- | -------------------------------------------------------------------- | ---------------------------------- |
| `search_library`          | Searches books, authors and series already in the caller's libraries | `GET /search`                      |
| `search_book_metadata`    | Looks a book up across the metadata providers                        | `GET /metadata-fetch/stream`       |
| `check_book_availability` | Says whether books are already in the library or requested           | `POST /book-requests/availability` |
| `create_book_request`     | Requests a book                                                      | `POST /book-requests`              |
| `list_book_requests`      | Lists the caller's requests                                          | `GET /book-requests`               |
| `get_book_request`        | Shows one request                                                    | `GET /book-requests/:id`           |
| `cancel_book_request`     | Cancels a request                                                    | `POST /book-requests/:id/cancel`   |

## How a call runs

A tool is an existing route. Calling it replays the request against that route with the caller's credential and address, so it passes through the same guards, validation, ownership checks and audit log as a direct API call, and can never do more than the route allows. A refusal comes back as a tool result with `isError: true` and the route's error body, such as `API_KEY_READ_ONLY`.

`tools/list` shows every tool to every caller; a tool the caller may not use answers with the route's `403`.

Requests that carry a browser `Origin` from another host are refused, so a web page cannot drive the endpoint through a visitor's browser.

## Adding a tool

Put `@McpTool` on the controller method:

```ts
@Get(':id')
@McpTool({
  name: 'get_book_request',
  description: 'Show one book request with its status, attempts and downloads.',
  inputSchema: { type: 'object', properties: { id: { type: 'integer', minimum: 1 } }, required: ['id'] },
})
getOne(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: RequestUser) {}
```

- An argument named like a `:param` in the path fills it. The rest become the query string of a `GET`, with lists joined by commas, or the JSON body of anything else.
- `inputSchema` is JSON Schema written by hand; the route's DTO still does the validation.
- A tool is marked read-only for clients when its route is a `GET` or is `@KeyReadSafe()`.
- Tool names must be unique. The server refuses to start with a duplicate.
- Leave out routes that refuse API keys, such as `@InteractiveOnly()` and App Attest routes.
