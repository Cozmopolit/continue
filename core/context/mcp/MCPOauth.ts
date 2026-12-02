import {
  OAuthClientProvider,
  auth,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  OAuthClientInformationFull,
  OAuthClientInformationSchema,
  OAuthTokens,
  OAuthTokensSchema,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { IDE } from "../..";

import http from "http";
import url from "url";
import { v4 as uuidv4 } from "uuid";
import { GlobalContext, GlobalContextType } from "../../util/GlobalContext";

// Use a Map to support concurrent authentications for different servers
interface MCPOauthContext {
  serverId: string;
  ide: IDE;
}
const authenticatingContexts = new Map<string, MCPOauthContext>();

// Map state parameters to server URLs for OAuth callback matching
const stateToServerUrl = new Map<string, string>();

// finishAuth must run on the originating streamable transport: it owns the
// resource metadata discovered from the 401 response. State -> transport is
// bound at the actual browser redirect, never guessed from the callback URL.
const streamableTransports = new Map<string, StreamableHTTPClientTransport>();
const stateToStreamableServerId = new Map<string, string>();

export function bindStreamableOAuthState(
  state: string,
  transport: StreamableHTTPClientTransport,
) {
  for (const [serverId, candidate] of streamableTransports) {
    if (candidate === transport) {
      stateToStreamableServerId.set(state, serverId);
      return;
    }
  }
  throw new Error(
    "Cannot bind OAuth state: streamable transport is not registered",
  );
}

export function registerStreamableOAuthTransport(
  serverId: string,
  transport: StreamableHTTPClientTransport,
) {
  streamableTransports.set(serverId, transport);
}

export function unregisterStreamableOAuthTransport(
  serverId: string,
  transport: StreamableHTTPClientTransport,
) {
  if (streamableTransports.get(serverId) === transport) {
    streamableTransports.delete(serverId);
    for (const [state, id] of stateToStreamableServerId) {
      if (id === serverId) {
        stateToStreamableServerId.delete(state);
      }
    }
  }
}

const PORT = 3000;

let serverInstance: http.Server | null = null;

const createServerForOAuth = () =>
  http.createServer(async (req, res) => {
    try {
      if (!req.url) {
        throw new Error("no url found");
      }

      const parsedUrl = url.parse(req.url, true);
      if (!parsedUrl.query["code"]) {
        throw new Error("no query params found");
      }

      const code = parsedUrl.query["code"] as string;
      const state = parsedUrl.query["state"] as string | undefined;

      // Only report success after the authorization code was exchanged. For
      // streamable-http that also completes the SDK's transport-specific flow.
      await handleMCPOauthCode(code, state);

      const html = `
<!DOCTYPE html>
<html>
<head><title>Authentication Complete</title></head>
<body>Authentication Complete. You can close this page now.</body>
</html>`;

      res.writeHead(200, {
        "Content-Type": "text/html",
      });
      res.end(html);
    } catch (error) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end(`Unexpected redirect error:  ${(error as Error).message}`);
    }
  });

type MCPOauthStorage = GlobalContextType["mcpOauthStorage"][string];
type MCPOauthStorageKey = keyof MCPOauthStorage;

export class MCPConnectionOauthProvider implements OAuthClientProvider {
  private globalContext: GlobalContext;
  private _redirectUrl: string;
  private _redirectUrlInitialized: Promise<void>;

  constructor(
    public oauthServerUrl: string,
    private ide: IDE,
    private streamableTransport?: StreamableHTTPClientTransport,
  ) {
    this.globalContext = new GlobalContext();
    // Set default redirect URL immediately for synchronous access
    this._redirectUrl = `http://localhost:${PORT}`;
    // Initialize actual redirect URL asynchronously
    this._redirectUrlInitialized = this._initializeRedirectUrl();
  }

  private async _initializeRedirectUrl(): Promise<void> {
    try {
      // If IDE supports getExternalUri (VS Code extension), use it for dynamic redirect URI
      if (this.ide.getExternalUri) {
        const localUri = `http://localhost:${PORT}`;
        const externalUri = await this.ide.getExternalUri(localUri);
        this._redirectUrl = externalUri;
      }
      // Otherwise keep the default localhost URL
    } catch (error) {
      console.error("Failed to initialize redirect URL:", error);
      // Keep default URL on error
    }
  }

  get redirectUrl() {
    // Always return a valid URL, even if initialization is pending
    return this._redirectUrl;
  }

  async ensureRedirectUrl(): Promise<string> {
    // Wait for initialization to complete before returning
    await this._redirectUrlInitialized;
    return this._redirectUrl;
  }

  get clientMetadata() {
    return {
      redirect_uris: [this.redirectUrl],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_name: "Continue Dev, Inc", // get this from package.json?
      client_uri: "https://continue.dev", // get this from package.json?
    };
  }

  private _getOauthStorage<K extends MCPOauthStorageKey>(key: K) {
    return this.globalContext.get("mcpOauthStorage")?.[this.oauthServerUrl]?.[
      key
    ];
  }

  private _updateOauthStorage<K extends MCPOauthStorageKey>(
    key: K,
    value: MCPOauthStorage[K],
  ) {
    const existingStorage = this.globalContext.get("mcpOauthStorage") ?? {};
    const existingServerStorage = existingStorage[this.oauthServerUrl] ?? {};

    this.globalContext.update("mcpOauthStorage", {
      ...existingStorage,
      [this.oauthServerUrl]: {
        ...existingServerStorage,
        [key]: value,
      },
    });
  }

  private _clearOauthStorage() {
    const existingStorage = this.globalContext.get("mcpOauthStorage") ?? {};
    delete existingStorage[this.oauthServerUrl];
    this.globalContext.update("mcpOauthStorage", existingStorage);
  }

  saveClientInformation(clientInformation: OAuthClientInformationFull) {
    this._updateOauthStorage("clientInformation", clientInformation);
  }

  async clientInformation() {
    const existingClientInformation =
      this._getOauthStorage("clientInformation");
    if (!existingClientInformation) {
      return undefined;
    }
    return await OAuthClientInformationSchema.parseAsync(
      existingClientInformation,
    );
  }

  async tokens() {
    const existingTokens = this._getOauthStorage("tokens");
    if (!existingTokens) {
      return undefined;
    }
    return await OAuthTokensSchema.parseAsync(existingTokens);
  }

  saveTokens(tokens: OAuthTokens) {
    this._updateOauthStorage("tokens", tokens);
  }

  codeVerifier(): string | Promise<string> {
    const existingCodeVerifier = this._getOauthStorage("codeVerifier");
    if (!existingCodeVerifier) {
      return "";
    }
    return existingCodeVerifier;
  }

  saveCodeVerifier(codeVerifier: string) {
    this._updateOauthStorage("codeVerifier", codeVerifier);
  }

  clear() {
    this._clearOauthStorage();
  }

  state() {
    // The SDK does not generate a state if the provider omits this method.
    // Bind this real authorization state to the issuing flow/server, not a
    // second value generated separately before the SDK starts authorization.
    const state = uuidv4();
    if (authenticatingContexts.has(this.oauthServerUrl)) {
      stateToServerUrl.set(state, this.oauthServerUrl);
    }
    return state;
  }

  setStreamableTransport(transport: StreamableHTTPClientTransport) {
    this.streamableTransport = transport;
  }

  async redirectToAuthorization(authorizationUrl: URL) {
    // Ensure redirect URL is initialized before proceeding
    await this.ensureRedirectUrl();

    // The SDK supplies the OAuth state in the authorization URL. Binding it
    // here (rather than parsing it back on callback) completes the exact
    // authorization -> transport -> finishAuth association independent of URL.
    if (this.streamableTransport) {
      const state = authorizationUrl.searchParams.get("state");
      if (!state) {
        throw new Error("MCP OAuth authorization URL has no state parameter");
      }
      bindStreamableOAuthState(state, this.streamableTransport);
    }

    // Only create the callback listener for the loopback redirect. The
    // browser-facing URI may instead be VS Code's external mapping; test the
    // loopback HTTP server through its actual bound address when needed.
    const loopbackUrl = new URL(this._redirectUrl);
    if (loopbackUrl.hostname === "localhost") {
      if (!serverInstance) {
        serverInstance = createServerForOAuth();
      }
      if (!serverInstance.listening) {
        await new Promise<void>((resolve, reject) => {
          serverInstance!.listen(PORT, () => {
            console.debug(
              `Server started for MCP Oauth process at http://localhost:${PORT}/`,
            );
            resolve();
          });
          serverInstance!.on("error", reject);
        });
      }
    }
    await this.ide.openUrl(authorizationUrl.toString());
  }
}

/**
 * Create an OAuth provider for an arbitrary MCP server URL. Used by transports
 * that accept an `authProvider` (e.g. StreamableHTTPClientTransport) so the SDK
 * can drive token injection, refresh and the authorization round-trip itself.
 */
export function createMCPOAuthProvider(
  mcpServerUrl: string,
  ide: IDE,
): MCPConnectionOauthProvider {
  return new MCPConnectionOauthProvider(mcpServerUrl, ide);
}

export async function getOauthToken(mcpServerUrl: string, ide: IDE) {
  const authProvider = new MCPConnectionOauthProvider(mcpServerUrl, ide);
  const tokens = await authProvider.tokens();
  return tokens?.access_token;
}

/**
 * checks if the authentication is already done for the current server
 * if not, starts the authentication process by opening a webpage url
 */
export async function performAuth(serverId: string, url: string, ide: IDE) {
  // A manual Authenticate click may need to finish an already-created SDK
  // transport, too. Its provider shares token storage with this temporary one,
  // while the callback completes the original transport via finishAuth.
  const authProvider = new MCPConnectionOauthProvider(
    url,
    ide,
    streamableTransports.get(serverId),
  );
  // Ensure redirect URL is ready before starting auth
  await authProvider.ensureRedirectUrl();

  authenticatingContexts.set(url, { serverId, ide });

  try {
    return await auth(authProvider, { serverUrl: url });
  } catch (error) {
    authenticatingContexts.delete(url);
    throw error;
  }
}

/**
 * Handle the authorization code received from the OAuth redirect. Streamable
 * HTTP must finish on its originating transport; the SSE flow has its own
 * provider/context path. The callback's response depends on this completing,
 * so errors are deliberately allowed to reach the HTTP handler.
 */
async function handleMCPOauthCode(authorizationCode: string, state?: string) {
  const streamableServerId = state
    ? stateToStreamableServerId.get(state)
    : undefined;

  if (streamableServerId) {
    const transport = streamableTransports.get(streamableServerId);
    if (!transport) {
      throw new Error("MCP OAuth streamable transport no longer exists");
    }

    await transport.finishAuth(authorizationCode);
    await closeOauthServer();
    unregisterStreamableOAuthTransport(streamableServerId, transport);
    const { MCPManagerSingleton } = await import("./MCPManagerSingleton");
    await MCPManagerSingleton.getInstance().refreshConnection(
      streamableServerId,
    );
    const urlFromState = state ? stateToServerUrl.get(state) : undefined;
    if (urlFromState) {
      authenticatingContexts.delete(urlFromState);
      stateToServerUrl.delete(state!);
    }
    return;
  }

  const urlFromState = state ? stateToServerUrl.get(state) : undefined;
  const serverUrl =
    urlFromState ??
    (authenticatingContexts.size === 1
      ? authenticatingContexts.keys().next().value
      : undefined);
  const context = serverUrl ? authenticatingContexts.get(serverUrl) : undefined;

  if (!serverUrl || !context) {
    throw new Error("No matching authenticating MCP OAuth context found");
  }

  const { ide, serverId } = context;
  try {
    const authProvider = new MCPConnectionOauthProvider(serverUrl, ide);
    await authProvider.ensureRedirectUrl();
    const authStatus = await auth(authProvider, {
      serverUrl,
      authorizationCode,
    });

    if (authStatus !== "AUTHORIZED") {
      throw new Error("MCP OAuth authorization did not complete");
    }

    await closeOauthServer();
    const { MCPManagerSingleton } = await import("./MCPManagerSingleton");
    await MCPManagerSingleton.getInstance().refreshConnection(serverId);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error("OAuth authorization failed:", errorMessage);
    await context.ide.showToast("error", `OAuth failed: ${errorMessage}`);
    throw error;
  } finally {
    authenticatingContexts.delete(serverUrl);
    if (state) {
      stateToServerUrl.delete(state);
    }
  }
}

async function closeOauthServer() {
  if (serverInstance) {
    await new Promise<void>((resolve) => {
      serverInstance!.close(() => {
        console.debug("Server for MCP Oauth process was closed");
        serverInstance = null;
        resolve();
      });
    });
  }
}

export function removeMCPAuth(url: string, ide: IDE) {
  const authProvider = new MCPConnectionOauthProvider(url, ide);
  authProvider.clear();
}
