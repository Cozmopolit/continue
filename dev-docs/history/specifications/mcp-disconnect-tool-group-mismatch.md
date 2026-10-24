# MCP Tool Grouping: `group` Keyed on `server.id`

**Status:** Implementiert
**Date:** 2026-10-24

## Problem / Motivation

Disconnecting an MCP server in the settings GUI ran an optimistic Redux
update that removed the server's tools by comparing `tool.group` against
`server.id`, while core assigned `group` from the server **name**:

```ts
// gui/src/pages/config/sections/ToolsSection.tsx (onDisconnect, before)
tools: config.tools.filter((tool) => tool.group !== server.id),

// core/config/profile/doLoadConfig.ts (before)
group: server.name,
```

This worked only because YAML- and JSON-configured MCP servers get
`id: name` (`convertYamlMcpConfigToInternalMcpOptions`,
core/config/yaml/yamlToContinueConfig.ts). The invariant was **not enforced
anywhere** — and the legacy config.json path
(`experimental.modelContextProtocolServers`, core/config/load.ts) violated
it: id = `continue-mcp-server-N`, name = `MCP Server` for **every** legacy
server.

Consequences on the legacy path:

- The optimistic filter never matched; tools of a disconnected server stayed
  in the GUI tool list. Transient only: the disable path triggers a config
  reload (see mcp-server-management.md), which replaced the optimistic state
  with the rebuilt tool list shortly after.
- All legacy servers shared one tool group (`MCP Server`), so the per-server
  group toggle (`toolGroupSettings`) enabled/disabled all of them at once.
  This symptom persisted until the fix below.

## Analysis

The codebase keyed MCP-server-related state on `id` in some places and on
`name` in others, under the silent assumption that both are equal:

| Consumer                                    | Key                   |
| ------------------------------------------- | --------------------- |
| `MCPManagerSingleton.connections` map       | `server.id`           |
| `encodeMCPToolUri(server.id, ...)`          | `server.id`           |
| `group` on tools (doLoadConfig)             | `server.name`         |
| GUI tool-group toggle (`toolGroupSettings`) | `server.name` (group) |
| GUI optimistic disconnect filter            | `server.id`           |

`name` is free-text YAML and not unique: two same-named YAML servers collide
in the connections map (same id) and shared one tool group. Any change to
how either key is assigned breaks the coincidental match silently — the
legacy path is the existing proof.

All readers of `tool.group` live in the GUI (`selectActiveTools`,
`ToolPoliciesGroup`, `ToolPolicyItem`, the plan-mode built-in filter); core
only assigns the field. The consumer set is therefore small and fully known.

## Decision: single key `server.id`

`group` is keyed on `server.id` everywhere:

- `core/config/profile/doLoadConfig.ts` — `group: server.id`
- `gui/src/pages/config/sections/ToolsSection.tsx` — the per-server
  `ToolPoliciesGroup` receives `groupName={server.id}`

Rationale:

- `id` is already the key for the connections map and tool URIs; the
  name-keyed `group` was the single outlier.
- For YAML/JSON servers `id === name`, so nothing changes there — including
  persisted `toolGroupSettings` keys (redux-persist localStorage), which
  remain valid. Behavior changes only where the invariant was violated (the
  legacy path), which is exactly where the bugs were.
- Cosmetic trade-off, legacy path only: the group-toggle tooltip ("Disable
  all tools in X group") shows the id instead of the name. The visible group
  header is hardcoded (`displayName="Tools"`) and unaffected.
- The plan-mode filter (`tool.group !== BUILT_IN_GROUP_NAME`) is unaffected;
  MCP server ids never collide with the built-in group name.

## Rejected Alternatives

- **Filter on `server.name` in `onDisconnect`:** on the legacy path,
  disconnecting one server would have removed the tools of _all_ legacy
  servers (shared group), and the shared-group toggle symptom would have
  remained.
- **Enforce `id === name` structurally:** legacy names are not unique
  (`MCP Server` for every server); renaming a deprecated config path is
  disproportionate.

## Affected Areas

- `core/config/profile/doLoadConfig.ts` — group assignment
- `gui/src/pages/config/sections/ToolsSection.tsx` — disconnect filter and
  per-server group key
- `gui/src/redux/selectors/selectActiveTools.ts` — group-policy filter
  (consumes the new key transparently, unchanged)
- `gui/src/pages/config/components/ToolPoliciesGroup.tsx` — group toggle
  (consumes the new key transparently, unchanged)
