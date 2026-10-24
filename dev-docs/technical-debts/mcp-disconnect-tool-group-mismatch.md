# MCP Tool Grouping Relies on an Unenforced id === name Invariant

**Status:** Open
**Date:** 2026-10-24

## Problem

Disconnecting an MCP server in the settings GUI runs an optimistic Redux
update that removes the server's tools by comparing `tool.group` against
`server.id`:

```ts
// gui/src/pages/config/sections/ToolsSection.tsx (onDisconnect)
tools: config.tools.filter((tool) => tool.group !== server.id),
```

Core assigns `group` from the server **name**:

```ts
// core/config/profile/doLoadConfig.ts
group: server.name,
```

This works only because YAML- and JSON-configured MCP servers get `id: name`
(`convertYamlMcpConfigToInternalMcpOptions`,
core/config/yaml/yamlToContinueConfig.ts). The invariant is **not enforced
anywhere** — and the legacy config.json path
(`experimental.modelContextProtocolServers`, core/config/load.ts) violates
it: id = `continue-mcp-server-N`, name = `MCP Server` for **every** legacy
server.

Consequences on the legacy path:

- The optimistic filter never matches; tools of a disconnected server stay
  in the GUI tool list until the next config reload replaces the state.
- All legacy servers share one tool group (`MCP Server`), so the per-server
  group toggle (`toolGroupSettings`) enables/disables all of them at once.

## Analysis

The codebase keys MCP-server-related state on `id` in some places and on
`name` in others, under the silent assumption that both are equal:

| Consumer                                    | Key                   |
| ------------------------------------------- | --------------------- |
| `MCPManagerSingleton.connections` map       | `server.id`           |
| `encodeMCPToolUri(server.id, ...)`          | `server.id`           |
| `group` on tools (doLoadConfig)             | `server.name`         |
| GUI tool-group toggle (`toolGroupSettings`) | `server.name` (group) |
| GUI optimistic disconnect filter            | `server.id`           |

`name` is free-text YAML and not unique: two same-named YAML servers collide
in the connections map (same id) and share one tool group. Any change to how
either key is assigned breaks the coincidental match silently — the legacy
path is the existing proof.

## Affected Areas

- `gui/src/pages/config/sections/ToolsSection.tsx` — `onDisconnect` optimistic filter
- `core/config/profile/doLoadConfig.ts` — `group: server.name`
- `core/config/load.ts` — legacy positional id assignment
- `core/config/yaml/yamlToContinueConfig.ts` — `id: name` (the invariant's only source)
- `core/context/mcp/MCPManagerSingleton.ts` — connections keyed by id
