import fs from "node:fs";
import http from "http";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { GlobalContext } from "../../util/GlobalContext";
import { getGlobalContextFilePath } from "../../util/paths";
import {
  createMCPOAuthProvider,
  getOauthToken,
  performAuth,
  registerStreamableOAuthTransport,
  removeMCPAuth,
} from "./MCPOauth";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MCPManagerSingleton } from "./MCPManagerSingleton";

// The real MCP auth SDK is mocked, but the callback HTTP handler is exercised.
// Its adapter is substituted so this test never depends on machine port 3000.
vi.mock("http", () => ({
  default: { createServer: vi.fn() },
}));
vi.mock("@modelcontextprotocol/sdk/client/auth.js", () => ({
  auth: vi.fn(),
}));

// Mock the MCPManagerSingleton to avoid circular imports
vi.mock("./MCPManagerSingleton", () => ({
  MCPManagerSingleton: {
    getInstance: vi.fn(() => ({
      refreshConnection: vi.fn(),
    })),
  },
}));

describe("MCPOauth", () => {
  let globalContextFilePath: string;
  let mockIde: any;
  let mockMcpServerId: string;
  let mockMcpServerUrl: string;
  let callbackHandler: http.RequestListener | undefined;
  const callbackServer = {
    listening: false,
    listen: vi.fn((_port: number, callback: () => void) => {
      callbackServer.listening = true;
      callback();
    }),
    close: vi.fn((callback: () => void) => {
      callbackServer.listening = false;
      callback();
    }),
    on: vi.fn(),
  };

  beforeEach(() => {
    callbackHandler = undefined;
    callbackServer.listening = false;
    vi.mocked(http.createServer).mockImplementation(((handler: any) => {
      callbackHandler = handler;
      return callbackServer;
    }) as any);
    // file is present in the core/test directory
    globalContextFilePath = getGlobalContextFilePath();
    if (fs.existsSync(globalContextFilePath)) {
      fs.unlinkSync(globalContextFilePath);
    }

    mockIde = {
      openUrl: vi.fn(),
      showToast: vi.fn(),
      getExternalUri: vi.fn((uri) => Promise.resolve(uri)),
    };

    mockMcpServerId = "test-server";
    mockMcpServerUrl = "https://test-server.com";

    vi.clearAllMocks();
  });

  afterEach(() => {
    if (fs.existsSync(globalContextFilePath)) {
      fs.unlinkSync(globalContextFilePath);
    }
  });

  describe("streamable HTTP OAuth callback", () => {
    test("finishes the transport that originated the browser authorization", async () => {
      const finishAuth = vi.fn().mockResolvedValue(undefined);
      const transport = {
        finishAuth,
      } as unknown as StreamableHTTPClientTransport;
      const refreshConnection = vi.fn().mockResolvedValue(undefined);
      vi.mocked(MCPManagerSingleton.getInstance).mockReturnValue({
        refreshConnection,
      } as any);

      registerStreamableOAuthTransport(mockMcpServerId, transport);
      const provider = createMCPOAuthProvider(mockMcpServerUrl, mockIde);
      provider.setStreamableTransport(transport);
      const authorizationUrl = new URL("https://auth.example/authorize");
      authorizationUrl.searchParams.set("state", provider.state());

      await provider.redirectToAuthorization(authorizationUrl);
      const state = authorizationUrl.searchParams.get("state");
      const response = {
        writeHead: vi.fn(),
        end: vi.fn(),
      };
      expect(callbackHandler).toBeDefined();
      await callbackHandler!(
        {
          url: `/?code=integration-test-code&state=${state}`,
        } as http.IncomingMessage,
        response as unknown as http.ServerResponse,
      );

      expect(response.writeHead).toHaveBeenCalledWith(
        200,
        expect.objectContaining({ "Content-Type": "text/html" }),
      );
      expect(response.end).toHaveBeenCalledWith(
        expect.stringContaining("Authentication Complete"),
      );
      expect(finishAuth).toHaveBeenCalledWith("integration-test-code");
      expect(refreshConnection).toHaveBeenCalledWith(mockMcpServerId);
      expect(mockIde.openUrl).toHaveBeenCalledWith(authorizationUrl.toString());
    });
  });

  describe("getOauthToken", () => {
    test("should return undefined when no tokens are stored", async () => {
      const result = await getOauthToken("https://test-server.com", mockIde);
      expect(result).toBeUndefined();
    });

    test("should return access token when tokens are stored", async () => {
      const globalContext = new GlobalContext();
      globalContext.update("mcpOauthStorage", {
        "https://test-server.com": {
          tokens: {
            access_token: "test-access-token",
            token_type: "Bearer",
          },
        },
      });

      const result = await getOauthToken("https://test-server.com", mockIde);
      expect(result).toBe("test-access-token");
    });

    test("should handle different server URLs independently", async () => {
      const globalContext = new GlobalContext();
      globalContext.update("mcpOauthStorage", {
        "https://server1.com": {
          tokens: {
            access_token: "token1",
            token_type: "Bearer",
          },
        },
        "https://server2.com": {
          tokens: {
            access_token: "token2",
            token_type: "Bearer",
          },
        },
      });

      const result1 = await getOauthToken("https://server1.com", mockIde);
      const result2 = await getOauthToken("https://server2.com", mockIde);
      const result3 = await getOauthToken("https://server3.com", mockIde);

      expect(result1).toBe("token1");
      expect(result2).toBe("token2");
      expect(result3).toBeUndefined();
    });
  });

  describe("performAuth", () => {
    test("should call auth with correct parameters and return auth result", async () => {
      const { auth } = await import("@modelcontextprotocol/sdk/client/auth.js");
      const mockAuth = vi.mocked(auth);
      mockAuth.mockResolvedValue("AUTHORIZED");

      const result = await performAuth(
        mockMcpServerId,
        mockMcpServerUrl,
        mockIde,
      );

      expect(mockAuth).toHaveBeenCalledWith(
        expect.any(Object), // MCPConnectionOauthProvider instance
        {
          serverUrl: "https://test-server.com",
        },
      );
      expect(result).toBe("AUTHORIZED");
    });
  });

  describe("removeMCPAuth", () => {
    test("should clear oauth storage for the server", () => {
      const globalContext = new GlobalContext();
      globalContext.update("mcpOauthStorage", {
        "https://test-server.com": {
          tokens: {
            access_token: "test-access-token",
            token_type: "Bearer",
          },
          clientInformation: {
            client_id: "test-client-id",
            redirect_uris: ["http://localhost:3000"],
          },
          codeVerifier: "test-code-verifier",
        },
        "https://other-server.com": {
          tokens: {
            access_token: "other-access-token",
            token_type: "Bearer",
          },
        },
      });

      removeMCPAuth(mockMcpServerUrl, mockIde);

      const updatedStorage = globalContext.get("mcpOauthStorage");
      expect(updatedStorage).toEqual({
        "https://other-server.com": {
          tokens: {
            access_token: "other-access-token",
            token_type: "Bearer",
          },
        },
      });
    });

    test("should handle non-existent server gracefully", () => {
      const globalContext = new GlobalContext();
      globalContext.update("mcpOauthStorage", {
        "https://other-server.com": {
          tokens: {
            access_token: "other-access-token",
            token_type: "Bearer",
          },
        },
      });

      removeMCPAuth(mockMcpServerUrl, mockIde);

      const updatedStorage = globalContext.get("mcpOauthStorage");
      expect(updatedStorage).toEqual({
        "https://other-server.com": {
          tokens: {
            access_token: "other-access-token",
            token_type: "Bearer",
          },
        },
      });
    });
  });

  describe("redirect URL handling", () => {
    test("should use getExternalUri when available for VS Code", async () => {
      const vscodeIde = {
        ...mockIde,
        getExternalUri: vi.fn((uri) =>
          Promise.resolve("https://vscode.dev/redirect"),
        ),
      };

      const { auth } = await import("@modelcontextprotocol/sdk/client/auth.js");
      const mockAuth = vi.mocked(auth);
      mockAuth.mockResolvedValue("AUTHORIZED");

      await performAuth(mockMcpServerId, mockMcpServerUrl, vscodeIde);

      expect(vscodeIde.getExternalUri).toHaveBeenCalledWith(
        "http://localhost:3000",
      );
    });

    test("should fallback to localhost when getExternalUri is not available", async () => {
      const ideWithoutExternalUri = {
        openUrl: vi.fn(() => Promise.resolve()),
        showToast: vi.fn(() => Promise.resolve()),
      };

      const { auth } = await import("@modelcontextprotocol/sdk/client/auth.js");
      const mockAuth = vi.mocked(auth);
      mockAuth.mockResolvedValue("AUTHORIZED");

      await performAuth(
        mockMcpServerId,
        mockMcpServerUrl,
        ideWithoutExternalUri as any,
      );

      // Should still work without getExternalUri
      expect(mockAuth).toHaveBeenCalled();
    });

    test("should handle getExternalUri errors gracefully", async () => {
      const errorIde = {
        ...mockIde,
        getExternalUri: vi.fn(() => Promise.reject(new Error("Network error"))),
      };

      const { auth } = await import("@modelcontextprotocol/sdk/client/auth.js");
      const mockAuth = vi.mocked(auth);
      mockAuth.mockResolvedValue("AUTHORIZED");

      // Should not throw, should fallback to localhost
      await performAuth(mockMcpServerId, mockMcpServerUrl, errorIde);

      expect(mockAuth).toHaveBeenCalled();
    });
  });

  describe("concurrent authentication", () => {
    test("should handle multiple concurrent auth flows", async () => {
      const { auth } = await import("@modelcontextprotocol/sdk/client/auth.js");
      const mockAuth = vi.mocked(auth);
      mockAuth.mockResolvedValue("AUTHORIZED");

      // Start two auth flows concurrently
      const [result1, result2] = await Promise.all([
        performAuth("server-1-id", "https://server1.com", mockIde),
        performAuth("server-2-id", "https://server2.com", mockIde),
      ]);

      expect(result1).toBe("AUTHORIZED");
      expect(result2).toBe("AUTHORIZED");
      expect(mockAuth).toHaveBeenCalledTimes(2);
    });
  });

  describe("error handling", () => {
    test("should clean up context on auth failure", async () => {
      const { auth } = await import("@modelcontextprotocol/sdk/client/auth.js");
      const mockAuth = vi.mocked(auth);

      // First successful call to set up the context
      mockAuth.mockResolvedValueOnce("AUTHORIZED");
      await performAuth(mockMcpServerId, mockMcpServerUrl, mockIde);

      // Reset mock for the failure test
      mockAuth.mockRejectedValueOnce(new Error("Auth failed"));

      // Second call that should fail and clean up
      await expect(
        performAuth(mockMcpServerId, mockMcpServerUrl, mockIde),
      ).rejects.toThrow("Auth failed");

      // Verify auth was called twice
      expect(mockAuth).toHaveBeenCalledTimes(2);

      // The context cleanup happens internally in performAuth's catch block
      // We can verify it indirectly by checking that a subsequent auth call works
      mockAuth.mockResolvedValueOnce("AUTHORIZED");
      const result = await performAuth(
        mockMcpServerId,
        mockMcpServerUrl,
        mockIde,
      );
      expect(result).toBe("AUTHORIZED");
    });

    test("should handle missing server URL", async () => {
      const { auth } = await import("@modelcontextprotocol/sdk/client/auth.js");
      const mockAuth = vi.mocked(auth);
      mockAuth.mockResolvedValue("AUTHORIZED");

      await performAuth("invalid-id", "", mockIde);

      // Should still attempt auth with empty URL
      expect(mockAuth).toHaveBeenCalled();
    });
  });
});
