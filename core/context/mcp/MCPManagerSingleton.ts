import { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { InternalMcpOptions, MCPServerStatus } from "../..";
import { GlobalContext } from "../../util/GlobalContext";
import MCPConnection, { MCPExtras } from "./MCPConnection";

export class MCPManagerSingleton {
  private static instance: MCPManagerSingleton;

  public onConnectionsRefreshed?: () => void;
  // Fired after a successful disable (setEnabled(false)) so consumers can
  // reload config state (the dead server's tools/endpoints must drop out).
  // Deliberately separate from onConnectionsRefreshed: a deliberate kill
  // must NOT trigger board identity registration retries or submenu
  // refreshes against the dead server.
  public onConnectionDisabled?: () => void;
  public connections: Map<string, MCPConnection> = new Map();

  private abortController: AbortController = new AbortController();
  // Boot-time snapshot, updated only by explicit enable/disable actions.
  // Once initialized, disk writes by another window must not undo this
  // process's state through an unrelated config reload.
  // (persist-mcp-server-enabled.md)
  private disabledServerIds: Set<string> | undefined;

  private getDisabledServerIds(): Set<string> {
    return (this.disabledServerIds ??= new Set(
      new GlobalContext().get("disabledMcpServerIds") ?? [],
    ));
  }

  private constructor() {}

  public static getInstance(): MCPManagerSingleton {
    if (!MCPManagerSingleton.instance) {
      MCPManagerSingleton.instance = new MCPManagerSingleton();
    }
    return MCPManagerSingleton.instance;
  }

  async setEnabled(serverId: string, enabled: boolean) {
    const disabled = this.getDisabledServerIds();
    if (enabled) {
      disabled.delete(serverId);
    } else {
      disabled.add(serverId);
    }

    const conn = this.connections.get(serverId);
    if (conn) {
      if (enabled) {
        conn.status = "not-connected";
        await this.refreshConnection(serverId);
      } else {
        try {
          await conn.disconnect(true);
          this.onConnectionDisabled?.();
        } catch (e) {
          console.error(`Error disconnecting from MCP server ${serverId}`, e);
        }
      }
    }
  }

  createConnection(id: string, options: InternalMcpOptions): MCPConnection {
    if (this.connections.has(id)) {
      return this.connections.get(id)!;
    } else {
      const connection = new MCPConnection(options);
      this.connections.set(id, connection);
      return connection;
    }
  }

  getConnection(id: string) {
    return this.connections.get(id);
  }

  async shutdown() {
    if (this.connections.size > 0) {
      await Promise.allSettled(
        Array.from(this.connections.entries()).map(([id, connection]) => {
          try {
            connection.abortController.abort();
            void connection.client.close();
          } finally {
            this.connections.delete(id);
          }
        }),
      );
    }
  }

  setConnections(
    servers: InternalMcpOptions[],
    forceRefresh: boolean,
    extras?: MCPExtras,
  ) {
    let refresh = false;

    // Remove any connections that are no longer in config
    Array.from(this.connections.entries()).forEach(([id, connection]) => {
      if (
        !servers.find(
          // Refresh the connection if TransportOptions changed
          (s) =>
            s.id === id && this.compareTransportOptions(connection.options, s),
        )
      ) {
        refresh = true;
        connection.abortController.abort();
        void connection.client.close();
        this.connections.delete(id);
      }
    });

    // Add any connections that are not yet in manager
    servers.forEach((server) => {
      if (this.connections.has(server.id)) {
        const conn = this.connections.get(server.id);
        if (conn) {
          // We need to update it. Some attributes may have changed, such as name, faviconUrl, etc.
          conn.options = server;
        }
      } else {
        refresh = true;
        const connection = new MCPConnection(server, extras);
        // Set this before refreshConnections: connectClient's disabled guard
        // then suppresses the initial attempt, not just subsequent reloads.
        if (this.getDisabledServerIds().has(server.id)) {
          connection.status = "disabled";
        }
        this.connections.set(server.id, connection);
      }
    });

    // NOTE the id is made by stringifying the options
    if (refresh) {
      void this.refreshConnections(forceRefresh);
    }
  }

  private compareTransportOptions(
    a: InternalMcpOptions,
    b: InternalMcpOptions,
  ): boolean {
    if (a.type !== b.type) {
      return false;
    }
    if ("command" in a && "command" in b) {
      return (
        a.command === b.command &&
        JSON.stringify(a.args) === JSON.stringify(b.args) &&
        this.compareEnv(a.env, b.env)
      );
    } else if ("url" in a && "url" in b) {
      return a.url === b.url;
    }
    return false;
  }

  private compareEnv(
    aEnv: Record<string, string> | undefined,
    bEnv: Record<string, string> | undefined,
  ): boolean {
    const a = aEnv ?? {};
    const b = bEnv ?? {};
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);

    return (
      aKeys.length === bKeys.length && aKeys.every((key) => a[key] === b[key])
    );
  }

  async refreshConnection(serverId: string) {
    const connection = this.connections.get(serverId);
    if (!connection) {
      throw new Error(`MCP Connection ${serverId} not found`);
    }
    await connection.connectClient(true, this.abortController.signal);
    if (this.onConnectionsRefreshed) {
      this.onConnectionsRefreshed();
    }
  }

  async refreshConnections(force: boolean) {
    this.abortController.abort();
    this.abortController = new AbortController();
    await Promise.race([
      new Promise((resolve) => {
        this.abortController.signal.addEventListener("abort", () => {
          resolve(undefined);
        });
      }),
      (async () => {
        await Promise.all(
          Array.from(this.connections.values()).map(async (connection) => {
            await connection.connectClient(force, this.abortController.signal);
          }),
        );
        if (this.onConnectionsRefreshed) {
          this.onConnectionsRefreshed();
        }
      })(),
    ]);
  }

  getStatuses(): (MCPServerStatus & { client: Client })[] {
    return Array.from(this.connections.values()).map((connection) => ({
      ...connection.getStatus(),
      client: connection.client,
    }));
  }

  setStatus(serverId: string, status: MCPServerStatus["status"]) {
    this.connections.get(serverId)!.status = status;
  }

  async getPrompt(
    serverName: string,
    promptName: string,
    args: Record<string, string> = {},
  ) {
    const connection = this.connections.get(serverName);
    if (!connection) {
      throw new Error(
        `Error getting prompt: MCP Connection ${serverName} not found`,
      );
    }
    return await connection.client.getPrompt({
      name: promptName,
      arguments: args,
    });
  }
}
