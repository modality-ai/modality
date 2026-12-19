# Modality MCP Kit

Run an MCP server inside a [Hono](https://hono.dev) app. Define tools with any Standard Schema library (Zod, Valibot, ArkType, Effect, Sury), mount them on a route, and serve both current and older MCP clients from one endpoint.

## Installation

```bash
bun add modality-mcp-kit hono
# or
npm install modality-mcp-kit hono
```

`hono` (v5) is a peer dependency.

## Hono integration

```typescript
import { Hono } from "hono";
import { z } from "zod";
import { FastHonoMcp } from "modality-mcp-kit";

const app = new Hono();

const mcp = new FastHonoMcp({
  name: "my-mcp-server",
  version: "1.0.0",
});

mcp.addTool({
  name: "get_user",
  description: "Get a user by ID",
  parameters: z.object({ id: z.string() }),
  execute: async ({ id }) => ({ id, name: "John" }),
});

// Mounts the MCP endpoint (POST /mcp) and a demo page (GET /)
mcp.initHono(app);

export default app; // Bun / Cloudflare Workers / Deno
```

Point any MCP client at `http://localhost:3000/mcp`.

### Config

| Option        | Default     | Description                                                       |
| ------------- | ----------- | ----------------------------------------------------------------- |
| `name`        | —           | Server name reported to clients (required)                        |
| `version`     | —           | Server version reported to clients (required)                     |
| `mcpPath`     | `/mcp`      | Route for the MCP endpoint                                        |
| `mcpDemoPath` | `/`         | Route for the connection demo page                                |
| `helloWorld`  | —           | Optional text shown on the demo page                              |
| `cacheTtlMs`  | `0`         | `ttlMs` cache hint on `server/discover`, `tools/list`, `prompts/list` |
| `cacheScope`  | `"private"` | `cacheScope` on the same results (`"public"` or `"private"`)      |

### Mounting on your own route

`initHono()` registers the routes for you. To control routing yourself, use the middleware directly:

```typescript
const mcp = new FastHonoMcp({ name: "my-mcp-server", version: "1.0.0", mcpPath: "/api/mcp" });
app.use("/api/mcp", mcp.handler());
```

### Tool results

`execute` can return:

- a `string`, sent as text content
- a plain object, sent as `structuredContent` plus a JSON text summary
- a full MCP `CallToolResult` (`content`, `structuredContent`, `isError`, `_meta`), passed through as is

A thrown error becomes a result with `isError: true` instead of breaking the request.

### Prompts

```typescript
mcp.addPrompt({
  name: "summarize",
  description: "Summarize a topic",
  arguments: [{ name: "style", enum: ["short", "detailed"], required: true }],
  load: async ({ style }) => `Summarize in a ${style} style.`,
});
```

`enum` values are also offered as `completion/complete` suggestions.

## OAuth authentication

MCP uses OAuth 2.1. Your MCP server is the **resource server**: it checks bearer tokens. A separate **authorization server** (Auth0, Keycloak, Cognito, your own…) issues them. MCP clients find the authorization server on their own through the metadata your server publishes, so they need no other configuration.

### Protecting your MCP server

`FastHonoMcp` has no built-in auth. Add it with Hono middleware registered **before** `initHono()`:

```typescript
import { Hono } from "hono";
import { FastHonoMcp } from "modality-mcp-kit";

const MCP_URL = "https://mcp.example.com/mcp";
const resourceMetadataUrl =
  "https://mcp.example.com/.well-known/oauth-protected-resource/mcp";

// Replace with your authorization server's token check
// (e.g. JWT verification with `jose`, or token introspection).
async function verifyAccessToken(token: string) {
  // return the token's claims, or null if invalid / expired
}

const app = new Hono();

// 1. Protected Resource Metadata (RFC 9728): tells clients where to log in
app.get("/.well-known/oauth-protected-resource/mcp", (c) =>
  c.json({
    resource: MCP_URL,
    authorization_servers: ["https://auth.example.com"],
    scopes_supported: ["mcp:tools"],
  })
);

// 2. Require a valid bearer token issued for this server
app.use("/mcp", async (c, next) => {
  if (c.req.method === "OPTIONS") return next(); // let CORS preflight through
  const token = c.req.header("authorization")?.match(/^Bearer (.+)$/)?.[1];
  const claims = token ? await verifyAccessToken(token) : null;
  if (!claims || claims.aud !== MCP_URL) {
    c.header(
      "WWW-Authenticate",
      `Bearer resource_metadata="${resourceMetadataUrl}", scope="mcp:tools"`
    );
    return c.json({ error: "unauthorized" }, 401);
  }
  await next();
});

// 3. Mount MCP after the auth middleware
const mcp = new FastHonoMcp({ name: "my-mcp-server", version: "1.0.0" });
mcp.initHono(app);
```

What the spec requires of your server:

- Answer requests without a valid token with `401` and a `WWW-Authenticate` header that includes `resource_metadata`. This is how clients start the login flow.
- Check that the token was issued **for this server**. Its audience (`aud`) must be your MCP URL. Never accept a token that was meant for another service.
- If the token is valid but missing a scope, answer `403` with `WWW-Authenticate: Bearer error="insufficient_scope", scope="…"`. The client can then ask the user for more access.

### Simple API key

For personal or internal servers, a fixed API key is enough. Hono's built-in `bearerAuth` handles it:

```typescript
import { Hono } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import { FastHonoMcp } from "modality-mcp-kit";

const app = new Hono();

app.use("/mcp", (c, next) =>
  c.req.method === "OPTIONS"
    ? next() // let CORS preflight through
    : bearerAuth({ token: process.env.MCP_API_KEY! })(c, next)
);

new FastHonoMcp({ name: "my-mcp-server", version: "1.0.0" }).initHono(app);
```

Clients send the key as a header. For example, in Claude Code:

```bash
claude mcp add --transport http my-server https://mcp.example.com/mcp \
  --header "Authorization: Bearer $MCP_API_KEY"
```

`token` also accepts an array of keys. For your own check, such as a database lookup, use `verifyToken: async (token, c) => boolean` instead.

An API key is not part of MCP's authorization flow, so clients cannot discover how to log in on their own. Each user has to set the header by hand. Use OAuth for servers that other people connect to.

### Proxying OAuth-protected servers

`mcpProxyHandler` adds a stored access token to each upstream request as `Authorization: Bearer …`, unless the client already sent its own `Authorization` header. Tokens are read from `~/.cache/counter/<sha1(serverUrl)[:12]>.json`, in the shape `{ "tokens": { "access_token": "…" } }`.

The kit does not run the OAuth login itself. Pass your own flow as the second argument. It runs on `GET /proxy/:mcpName/_allow` and must write the token file:

```typescript
import { writeFileSync } from "node:fs";
import { mcpProxyHandler, getOAuthCachePath } from "modality-mcp-kit";

const proxy = mcpProxyHandler(servers, async (serverUrl, mcpName) => {
  const tokens = await runYourOAuthFlow(serverUrl); // e.g. PKCE in a browser
  writeFileSync(getOAuthCachePath(serverUrl), JSON.stringify({ tokens }));
  return { status: "authorized", message: `${mcpName} connected` };
});

app.all("/proxy/:mcpName", proxy);
app.all("/proxy/:mcpName/*", proxy);
```

To log out, call `GET /proxy/:mcpName/_clear-auth`, or `clearStoredOAuthTokens(serverUrl)` in code.

## Protocol support

One endpoint serves both protocol eras:

| Client speaks                   | How it is served                                                                                                                                                          |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `2026-07-28`                    | Stateless. The version and client capabilities come from each request's `_meta`, mirrored in the `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers. Supports `server/discover`. No session. |
| `2024-11-05` to `2025-11-25`    | `initialize` handshake with an `Mcp-Session-Id` session, ended with `DELETE`.                                                                                             |

Supported methods: `tools/list`, `tools/call`, `prompts/list`, `prompts/get`, `completion/complete`, `server/discover`. Legacy clients can also call `ping` and `logging/setLevel`.

## Registering AI SDK style tools

If your tools already use `inputSchema` (AI SDK style), `setupAITools` registers them. It renames `inputSchema` to `parameters` and uses the object key as the tool name when `name` is not set:

```typescript
import { setupAITools } from "modality-mcp-kit";

setupAITools(
  {
    get_user: {
      description: "Get a user by ID",
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => ({ id, name: "John" }),
    },
  },
  mcp
);
```

## MCP proxy

Proxies other MCP servers through your Hono app, with response caching and stored OAuth tokens:

```typescript
import { mcpProxyHandler, mcpProxyListHandler } from "modality-mcp-kit";

const servers = {
  github: { url: "https://example.com/mcp", description: "GitHub MCP" },
};

app.get("/proxy", mcpProxyListHandler(servers));
app.all("/proxy/:mcpName", mcpProxyHandler(servers));
app.all("/proxy/:mcpName/*", mcpProxyHandler(servers));
```

Helper routes under `/proxy/:mcpName/`:

- `_tools` returns the upstream tool list (`?names` for names only)
- `_cache` lists cached responses
- `_allow` runs the OAuth flow (see [Proxying OAuth-protected servers](#proxying-oauth-protected-servers))
- `_clear-auth` clears stored OAuth tokens

To fetch the tool list, the proxy tries a `2026-07-28` request first and falls back to `initialize` for older servers.

## Schema conversion

```typescript
import { toJsonSchema } from "modality-mcp-kit";

const jsonSchema = await toJsonSchema(z.object({ id: z.string() }));
```

## CLI

`modality-mcp` starts a server from the current project. It reads `name`, `version` and an optional `mcp` block (`port`, `host`, `mcpPath`, `methodsDir`, `helloWorld`) from `package.json`:

```bash
bunx modality-mcp
```

## Repository

- **GitHub**: https://github.com/modality-ai/modality/tree/main/modality-mcp-kit 
- **NPM**: https://www.npmjs.com/package/modality-mcp-kit
