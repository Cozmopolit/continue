# OAuth for Streamable-HTTP MCP Servers

**Status:** Implementiert
**Date:** 2026-12-02

## Problem / Motivation

Remote MCP servers reached over `streamable-http` cannot use the fork's
interactive OAuth-2.1 flow (Dynamic Client Registration + browser
authorization). OAuth is wired exclusively into the SSE transport
(`core/context/mcp/MCPConnection.ts`: `// currently support oauth for sse
transports only`). A `streamable-http` server that requires authorization
(e.g. Miro MCP) therefore only ends in `status = "error"` with
`isProtectedResource = true`, without ever starting a login. Users are forced
to fall back to a static `apiKey`/PAT even though the server offers OAuth.

## Scope

- `core/context/mcp/MCPConnection.ts`: create and attach an OAuth provider for
  the streamable-http transport; surface token + re-auth on 401.
- `core/context/mcp/MCPOauth.ts`: expose the provider factory for reuse by the
  connection (today it is private), keep redirect/token storage unchanged.
- Reuse the existing `mcp/authenticate` / `mcp/removeAuthentication` protocol
  messages in `core/core.ts` — no new UI surface.

**Out of Scope:**

- No change to token storage (stays in `globalContext` `mcpOauthStorage`).
- No change to the loopback redirect mechanism (port 3000 / `getExternalUri`).
- No new MCP SDK version upgrade; stays on the pinned v1 SDK whose
  `StreamableHTTPClientTransport` accepts an `authProvider`.
- stdio / websocket transports (no OAuth concept there).

## Analysis

The generic OAuth machinery already exists and is transport-agnostic:
`MCPConnectionOauthProvider implements OAuthClientProvider` (MCPOauth.ts)
handles client-information persistence (Dynamic Client Registration), token
persistence, PKCE code verifier, browser redirect via `ide.openUrl`, and the
loopback callback that exchanges the code and triggers `refreshConnection`.

What is missing is purely the wiring on the streamable-http side:

1. **No provider at the transport.** `constructHttpTransport`
   (~`MCPConnection.ts` 1360–1381) builds `StreamableHTTPClientTransport` with
   only `requestInit.headers` (= `requestOptions.headers` + static `apiKey`).
   The pinned v1 SDK explicitly supports an `authProvider?: OAuthClientProvider`
   option on `StreamableHTTPClientTransportOptions` (verified in
   `core/node_modules/@modelcontextprotocol/sdk/.../client/streamableHttp.d.ts`)
   — unused today. When set, the SDK: uses any existing access token, refreshes
   it via the provider on expiry, and otherwise calls
   `provider.redirectToAuthorization` and throws `UnauthorizedError` from
   `connect`. After the user authorizes, `StreamableHTTPClientTransport.finishAuth(code)`
   must be called before retrying. This is exactly the contract
   `MCPConnectionOauthProvider` already implements.
2. **No token pickup.** The `getOauthToken(...)` call that writes
   `Authorization: Bearer …` lives inside `if (options.type === "sse")`
   (~972–990); streamable-http never reads stored tokens. With an
   `authProvider` attached, this manual header step is unnecessary for
   streamable-http — the SDK injects the token itself.
3. **401 is terminal, not actionable.** `is401Error` (~371) only sets
   `isProtectedResource = true` in the connect catch (~1212); no auth flow is
   triggered. With `authProvider` present, the same SDK machinery that SSE uses
   drives the redirect → `finishAuth` → reconnect sequence.

Note the no-explicit-type fallback (~1080–1102) tries streamable-http then
SSE; with a provider attached at construction time, both attempts share the
same provider regardless of which transport wins.

## Solution

Give the streamable-http transport the same OAuth provider SSE uses, and let
the SDK's built-in `authProvider` contract drive token injection, refresh, and
the authorization round-trip. No manual `Authorization` header handling and no
bespoke refresh loop are added on the streamable-http side.

1. **Expose the provider.** In `MCPOauth.ts` export a factory
   `createMCPOAuthProvider(url: string, ide: IDE): MCPConnectionOauthProvider`
   (or export the class). Single source for provider instances; SSE keeps its
   current behavior unchanged.

2. **Attach the provider at construction.** In `constructHttpTransport`,
   instantiate the provider for `options.url` and pass it as `authProvider` to
   `StreamableHTTPClientTransport`. Keep merging `requestOptions.headers` and
   the static `apiKey`: a configured `apiKey` stays the simplest route and wins
   in the headers; the provider covers the no-key OAuth case (Miro). Construct
   the provider synchronously — its `redirectUrl` already defaults to
   `http://localhost:3000` and is refined by `ensureRedirectUrl()`.

3. **Drive the authorization round-trip on its originating transport.** With
   `authProvider` attached, the SDK throws `UnauthorizedError` from `connect`
   after `redirectToAuthorization`. The loopback callback must then call
   `finishAuth(code)` on the **same `StreamableHTTPClientTransport` instance**
   that generated the authorization URL. A fresh provider/connection alone is
   insufficient: the originating transport owns resource metadata discovered
   from the 401 response. Its provider is linked to that transport at
   construction; `redirectToAuthorization` binds the browser authorization
   `state` to the registered connection id; the callback resolves that exact
   transport, awaits `finishAuth`, and only then reconnects. The
   `mcp/startAuthentication` handler uses the same binding if a flow is
   explicitly restarted. The HTTP response reports success only after the
   token exchange completes. `is401Error` recognizes `UnauthorizedError` so
   `isProtectedResource` is set for streamable-http; the
   `mcp/startAuthentication` / `mcp/removeAuthentication` affordance is
   transport-agnostic.

4. **Token refresh.** Rely on the SDK: per request it consults
   `authProvider.tokens()` and, on expiry/401, uses the stored `refresh_token`
   via the provider's `clientMetadata` (already declares `refresh_token` in
   `grant_types`). If the SDK cannot recover, the user re-runs
   `mcp/authenticate`.

**Flow binding (R1):** the SDK drives the OAuth flow for streamable-http via
the attached `authProvider` (redirect → `finishAuth` → reconnect). `performAuth`
remains the driver for SSE; an explicit `mcp/startAuthentication` for a
streamable server likewise completes through the originating transport's
state-to-transport binding, not through the SSE token-exchange callback path.

**Header precedence (R2):** when a static `apiKey` is configured it takes
precedence and is sent as the `Authorization` header; no OAuth provider is
attached to that transport. When no `apiKey` is set, the SDK injects the OAuth
token itself — the manual `Authorization` header must not be set a second time
for streamable-http.

## Implementation Checklist

- [x] `MCPOauth.ts`: exported `MCPConnectionOauthProvider` and added factory
      `createMCPOAuthProvider(url, ide)` so `MCPConnection` can construct an
      `OAuthClientProvider` for an arbitrary server URL.
- [x] `MCPConnection.ts` `constructHttpTransport`: create the provider and pass
      `authProvider` to `StreamableHTTPClientTransport`; header/`apiKey` merge
      kept (no manual `Authorization` injection; `apiKey` precedence — provider
      only attached when no `apiKey` is set).
- [x] `MCPConnection.ts` `is401Error`: added `error instanceof UnauthorizedError`
      so streamable-http sets `isProtectedResource = true`.
- [x] `core/core.ts` + GUI: no change needed — `mcp/startAuthentication` /
      `mcp/removeAuthentication` are transport-agnostic (verified in
      `passThrough.ts`, `protocol/core.ts`, `ToolsSection.tsx`); `performAuth`
      → `refreshConnection` covers the post-auth reconnect.
- [x] Verify build of `core` is green: `npx tsc --noEmit` → exit 0.
