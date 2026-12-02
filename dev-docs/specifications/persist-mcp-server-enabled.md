# Persist MCP Server Enabled State

**Status:** Implementiert
**Date:** 2026-12-02

## Problem / Motivation

A user disables an infrequently needed MCP server (for example Miro) so its
tool definitions stay out of the model context, and enables it explicitly
when needed. The server-card Disconnect action only changes the in-memory
MCP manager. A new extension host reconnects every configured server and
loses that choice. Tool-group filtering alone is not a connection-level user
preference and cannot cover all core consumers of a connected MCP server.

## Scope

- Persist the server-card enabled choice across config reloads and restarts.
- Apply disabled choices before the initial MCP connection attempt.
- Preserve explicit GUI Disconnect and Reload-of-disabled-server semantics.

**Out of Scope:** Tool/group authorization policies, YAML admin defaults,
workspace/profile-scoped preferences, automatic context-dependent enabling,
and changes to CITT.MCP server behavior.

## Analysis

- `gui/src/pages/config/sections/ToolsSection.tsx`: Disconnect calls
  `mcp/setServerEnabled(false)`. Reload on a disabled server calls the same
  message with `true`. These are the state-changing GUI paths.
- `core/core.ts`: the handler calls `MCPManagerSingleton.setEnabled()` but
  does not persist its argument.
- YAML and legacy configuration both call
  `MCPManagerSingleton.setConnections()`. A newly created MCPConnection is
  not disabled, so the absent persisted state reconnects it.
- `GlobalContext` already stores per-user MCP proxy endpoint overrides by
  `server.id`; its same storage mechanism is suitable for this override.
  `disabledMcpServerIds: string[]` preserves default-enabled behavior for
  servers without an entry.

## Solution

- `MCPManagerSingleton` lazily reads `disabledMcpServerIds` before creating
  any configured connection. Both YAML and legacy loaders transition through
  this gate. The manager thereafter retains its process-local snapshot;
  `setEnabled` updates it before reconnecting or disconnecting.
- `MCPManagerSingleton.setConnections` marks a newly created connection
  disabled before `refreshConnections()`. `MCPConnection.connectClient`'s
  existing disabled guard suppresses its initial and later attempts.
- Disable sets `MCPConnection.status = "disabled"` before either of its
  awaited transport/client closes, safely sequence-wise, and repeats it in a
  `finally`. Cleanup errors still propagate and are logged, but cannot leave
  the preference ineffective or permit an immediate refresh to reconnect.
- Retained and removed connections keep their existing reconciliation and
  cleanup semantics. `setEnabled`'s in-memory preference applies directly;
  persistence remains the GUI handler's responsibility, while the separate
  deployment tool's explicitly temporary disable is unchanged.
- If transport changes require replacement of a disabled connection, the
  replacement starts disabled and has no stale resource inventory.
- `core/core.ts` persists the argument of `mcp/setServerEnabled` before
  delegating to the manager: remove an enabled id, add a disabled id without
  duplicates, preserve choices for configured servers not currently loaded.
- No GUI changes: existing status displays and explicit Disconnect/Reload
  controls already represent the semantics.
- Persisted ids are ignored after the corresponding server is removed or
  renamed. The model context never receives tools from a server whose
  connection status is `disabled`.

## Implementation Checklist

- [x] `core/util/GlobalContext.ts`: add the disabled-id list.
- [x] `core/context/mcp/MCPManagerSingleton.ts`: lazily load/apply the saved
      set at configured connection creation; carry explicit toggles in
      memory; preserve existing disabled/removed connection semantics.
- [x] `core/context/mcp/MCPConnection.ts`: make disabled status reliable
      during and after asynchronous close/cleanup; retain error propagation.
- [x] `core/core.ts`: save the enabled choice in the existing protocol
      handler.
- [x] `dev-docs/how-tos/config-yaml-models.md`: document the scope and
      lifecycle of the user override.
