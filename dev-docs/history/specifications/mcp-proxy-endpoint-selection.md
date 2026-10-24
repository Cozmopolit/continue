# MCP Proxy Endpoint Selection (Endpoint Whitelist)

**Status:** Implementiert
**Date:** 2026-10-24

## Problem / Motivation

A proxy-capable MCP server (CITT.MCP) advertises every configured endpoint
via `proxy/endpoints` — several hundred in the company deployment, mostly
OpenRouter. Every advertised endpoint currently becomes a discovered model
(mcpProxyModelDiscovery.ts → `modelsByRole`), flooding the model picker with
an unusable list. The company rollout needs colleagues to see a curated,
explicitly chosen subset — without anyone ever touching an API key.

## Scope

- Persisted endpoint selection per MCP server, two layers: YAML admin
  default (`includeEndpoints`) + per-user override (GlobalContext)
- Discovery-time filtering in core (`collectProxyEndpoints`)
- Settings GUI: expandable "Proxy Endpoints" section on the MCP server card
- New core protocol message to persist the selection from the GUI

**Out of Scope:**

- CITT-side endpoint curation (what a server advertises stays CITT config)
- Per-profile or per-role selection (selection is global per server, covers
  chat/embed/rerank uniformly)
- Fixing the id/name coupling documented in
  mcp-disconnect-tool-group-mismatch.md

## Analysis

Verified current-state facts:

- Endpoint flow: `MCPConnection.fetchProxyData()` →
  `MCPServerStatus.proxyEndpoints` → `collectProxyEndpoints()` (filters:
  connected + proxy capability + complete data) →
  `proxyEndpointToModelDescription()` → `modelsByRole` push in
  doLoadConfig.ts. No user-facing filter exists anywhere in the chain.
- **Selection key:** for YAML- and JSON-configured MCP servers,
  `server.id === server.name` (`convertYamlMcpConfigToInternalMcpOptions`
  sets `id: name`). The id is stable across option edits (args/env/command)
  and changes only on rename. Only the legacy config.json path assigns
  positional ids — see mcp-disconnect-tool-group-mismatch.md. `server.id`
  is therefore a usable persistence key for YAML/JSON servers.
- The tool-policy precedent (redux `ui.toolSettings` + redux-persist
  localStorage, GUI-side filtering in `selectActiveTools`) is **not**
  applicable: `modelsByRole` is built in core and consumed by several
  parties (model picker, selected-model rectification, other IDEs).
  Filtering must happen at discovery time in core, with core-readable
  persistence.
- `MCPServerStatus` is serialized to the GUI
  (`store.config.config.mcpServerStatuses`) — decorating it with the
  resolved selection gives the settings page its state without new async
  round-trips.
- Selected-model rectification tolerates vanishing models (selectedModels.ts:
  no title match → fallback), so filtering out a currently selected model
  is safe.
- Config reload is cheap: `reloadConfig` re-runs doLoadConfig; MCP
  connections persist (`setConnections` diffs by transport options). A
  reload per toggle is acceptable.

## Solution

### Selection model (two layers)

```
effective selection(server) =
    GlobalContext.proxyEndpointSelection[server.id]   (user override)
  ?? server.includeEndpoints                          (YAML admin default)
  ?? []                                               (nothing selected)
```

- Absence of both layers ⇒ **no endpoints discovered**. Breaking change vs.
  today's discover-everything behavior; intended (the full list is the
  problem being solved).
- `includeEndpoints: []` ≡ absent (both mean "none"); the field only ever
  grants.
- Matching by `endpoint.id`, exact, case-sensitive. Selection entries
  referencing no-longer-advertised endpoints are inert but kept (they
  re-activate if the endpoint returns).

### YAML layer (admin default)

New optional field on every `mcpServers` entry:

```yaml
mcpServers:
  CITT:
    command: <Startkommando CITT.MCP>
    includeEndpoints: [azure-gpt-5.6-sol, claude-opus-4.6]
```

Flow: `baseMcpServerSchema` (packages/config-yaml/src/schemas/mcp/index.ts)
→ `convertYamlMcpConfigToInternalMcpOptions` (shared object)
→ `InternalMcpOptions.includeEndpoints` → `MCPServerStatus` (extends
`InternalMcpOptions`) → readable in doLoadConfig.

### User layer (per-user override)

New `GlobalContextType` key (core/util/GlobalContext.ts):

```ts
proxyEndpointSelection: { [serverId: string]: string[] };
```

Written only via the new protocol message; read during doLoadConfig.

### Discovery filtering

doLoadConfig resolves the effective selection per server, decorates each
status with `selectedProxyEndpointIds: string[]` (new optional
`MCPServerStatus` field, serialized to GUI), and passes the resolved map
into `discoverProxyModels()`. `collectProxyEndpoints()` drops endpoints not
in the effective selection, before `proxyEndpointToModelDescription()`.
Existing filters (connected/capability/apiType/connection/instantiation)
are unchanged.

### Protocol

```ts
"mcp/setProxyEndpointSelection": [
  { serverId: string; endpointIds: string[] },
  void,
];
```

Handler (core.ts): immutable update of
`GlobalContext.proxyEndpointSelection[serverId]`, then
`configHandler.reloadConfig("Proxy endpoint selection changed")`. No MCP
reconnect — filtering happens at config load.

### GUI

New expandable "Proxy Endpoints" section on the MCP server card
(`MCPServerPreview`), rendered when `server.proxyCapabilities?.proxy` and
`server.proxyEndpoints?.length`:

- One row per advertised endpoint: `endpoint.id` (with `endpoint.name` as
  secondary text) + apiType badge.
- `ToggleSwitch` per row reflecting membership in
  `server.selectedProxyEndpointIds`.
- Section styled after `ToolPoliciesGroup` (card, expand header, hover rows)
  so it blends into the Tools page; header badge shows `n/m` (bare `m` when
  all are selected, mirroring the tools badge).
- Display-only filter input atop the rows: case-insensitive substring match
  on endpoint id and name narrows the listed rows; the selection itself is
  untouched (finding endpoints at hundreds of entries).
- Header master toggle as the bulk action (justified at hundreds of
  endpoints): on when any visible endpoint is selected; toggling clears or
  selects the visible endpoints — all endpoints when no filter is active,
  the matching subset while filtered.
- Toggle action: compute the new id array locally, dispatch
  `mcp/setProxyEndpointSelection`. Rendering stays props-driven (no
  optimistic local state) — the config reload re-renders from
  `selectedProxyEndpointIds`. Rapid successive toggles accumulate on the
  last dispatched selection so intermediate toggles survive the stale
  reload window.
- Static hint line: endpoints with unsupported apiTypes never become
  models (they stay listed and toggleable; discovery keeps skipping them).

### Key-stability limitation (documented behavior)

Renaming a server in YAML orphans its stored selection (new id →
default-none ⇒ no endpoints until reselected). Legacy config.json servers
(positional ids) are unsupported: no selection is keyed on them, discovery
treats them as unselected (no endpoints).

### Docs

config-yaml-models.md §2 gains the selection mechanism: `includeEndpoints`
field, settings page, default-none semantics, layer precedence.

## Implementation Checklist

- [x] packages/config-yaml/src/schemas/mcp/index.ts: `baseMcpServerSchema`
      += `includeEndpoints: z.array(z.string()).optional()`
- [x] core/index.d.ts: `BaseInternalMCPOptions` += `includeEndpoints?: string[]`;
      `MCPServerStatus` += `selectedProxyEndpointIds?: string[]`
- [x] core/util/GlobalContext.ts: `GlobalContextType` +=
      `proxyEndpointSelection: { [serverId: string]: string[] }`
- [x] core/protocol/core.ts: add `"mcp/setProxyEndpointSelection"` message type
- [x] core/config/yaml/yamlToContinueConfig.ts: pass `includeEndpoints`
      through in `convertYamlMcpConfigToInternalMcpOptions`
- [x] core/config/mcpProxyModelDiscovery.ts: selection filter in
      `collectProxyEndpoints()` / `discoverProxyModels()` (signature change;
      keep existing vitest file compiling per \_IMPLEMENTATION.md phase 4)
- [x] core/config/profile/doLoadConfig.ts: resolve effective selection,
      decorate statuses with `selectedProxyEndpointIds`, pass into discovery
- [x] core/core.ts: handler `mcp/setProxyEndpointSelection`
      (persist + reloadConfig)
- [x] gui: "Proxy Endpoints" section on `MCPServerPreview` (rows, toggles,
      counts, bulk actions, apiType hint)
- [x] dev-docs/how-tos/config-yaml-models.md: document selection layers +
      default-none semantics
