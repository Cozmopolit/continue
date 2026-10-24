import { ConfigYaml, parseConfigYaml } from "@continuedev/config-yaml";
import {
  ArrowPathIcon,
  ChevronDownIcon,
  CircleStackIcon,
  CommandLineIcon,
  EllipsisVerticalIcon,
  GlobeAltIcon,
  PencilIcon,
  PlayCircleIcon,
  ServerIcon,
  StopCircleIcon,
  UserCircleIcon,
} from "@heroicons/react/24/outline";
import { MCPConnectionStatus, MCPServerStatus } from "core";
import { BUILT_IN_GROUP_NAME } from "core/tools/builtIn";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import Alert from "../../../components/gui/Alert";
import Switch from "../../../components/gui/Switch";
import { ToolTip } from "../../../components/gui/Tooltip";
import { useEditBlock } from "../../../components/mainInput/Lump/useEditBlock";
import {
  Button,
  Card,
  EmptyState,
  Listbox,
  ListboxButton,
  ListboxOption,
  ListboxOptions,
} from "../../../components/ui";
import { useAuth } from "../../../context/Auth";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../../../redux/hooks";
import { updateConfig } from "../../../redux/slices/configSlice";
import { ConfigHeader } from "../components/ConfigHeader";
import { ToolPoliciesGroup } from "../components/ToolPoliciesGroup";

interface MCPServerStatusProps {
  allToolsOff: boolean;
  server: MCPServerStatus;
  serverFromYaml?: NonNullable<ConfigYaml["mcpServers"]>[number];
  duplicateDetection: Record<string, boolean>;
}

const ServerStatusTooltip: Record<MCPConnectionStatus, string> = {
  connected: "Active",
  connecting: "Connecting",
  "not-connected": "Inactive",
  disabled: "Off",
  authenticating: "Authenticating",
  error: "Error",
};

const ServerStatusColor: Record<MCPConnectionStatus, string> = {
  connected: "bg-success",
  connecting: "bg-warning",
  "not-connected": "bg-description-muted",
  disabled: "bg-description-muted",
  authenticating: "bg-warning",
  error: "bg-error",
};

interface ProxyEndpointsSectionProps {
  server: MCPServerStatus;
  isExpanded: boolean;
  onToggleSection: () => void;
}

// Expandable whitelist editor for proxy-capable MCP servers
// (mcp-proxy-endpoint-selection.md). Toggles dispatch
// "mcp/setProxyEndpointSelection"; core persists the override and
// reloads the config, so this section re-renders from
// server.selectedProxyEndpointIds — no optimistic local state.
// Layout mirrors ToolPoliciesGroup (card, header with master toggle,
// hover rows) so the section blends into the Tools page. Module-level
// (not inline in MCPServerPreview) so the filter input keeps focus and
// state across re-renders.
function ProxyEndpointsSection({
  server,
  isExpanded,
  onToggleSection,
}: ProxyEndpointsSectionProps) {
  const ideMessenger = useContext(IdeMessengerContext);
  const [endpointFilter, setEndpointFilter] = useState("");

  // Accumulator for rapid successive toggles: each toggle dispatches
  // "mcp/setProxyEndpointSelection" and the section re-renders only after
  // the config reload round-trip. Computing a follow-up toggle from the
  // (stale) props in that window would silently drop earlier toggles, so
  // rapid toggles chain on the last dispatched selection instead.
  // Rendering stays props-driven (no optimistic UI); the ref is cleared
  // once the reloaded props converge with it.
  const pendingEndpointSelectionRef = useRef<Set<string> | null>(null);
  useEffect(() => {
    const pending = pendingEndpointSelectionRef.current;
    if (!pending) {
      return;
    }
    const fromProps = new Set(server.selectedProxyEndpointIds ?? []);
    if (
      fromProps.size === pending.size &&
      [...fromProps].every((id) => pending.has(id))
    ) {
      pendingEndpointSelectionRef.current = null;
    }
  }, [server.selectedProxyEndpointIds]);

  const endpoints = server.proxyEndpoints ?? [];
  const selectedIds = new Set(server.selectedProxyEndpointIds ?? []);
  const selectedCount = endpoints.filter((e) => selectedIds.has(e.id)).length;
  const badgeText =
    selectedCount === endpoints.length
      ? endpoints.length.toString()
      : `${selectedCount}/${endpoints.length}`;

  // Display-only filter: narrows the listed rows by case-insensitive
  // substring match on id/name; the selection itself is untouched.
  const normalizedFilter = endpointFilter.trim().toLowerCase();
  const visibleEndpoints = normalizedFilter
    ? endpoints.filter(
        (e) =>
          e.id.toLowerCase().includes(normalizedFilter) ||
          (e.name?.toLowerCase().includes(normalizedFilter) ?? false),
      )
    : endpoints;
  const anyVisibleSelected = visibleEndpoints.some((e) =>
    selectedIds.has(e.id),
  );

  const dispatchSelection = (next: Set<string>) => {
    pendingEndpointSelectionRef.current = next;
    ideMessenger
      .request("mcp/setProxyEndpointSelection", {
        serverId: server.id,
        endpointIds: [...next],
      })
      .catch((err) =>
        console.error("Failed to set proxy endpoint selection", err),
      );
  };

  const toggleEndpoint = (endpointId: string) => {
    const next = new Set(
      pendingEndpointSelectionRef.current ??
        server.selectedProxyEndpointIds ??
        [],
    );
    if (next.has(endpointId)) {
      next.delete(endpointId);
    } else {
      next.add(endpointId);
    }
    dispatchSelection(next);
  };

  // Master toggle: with an active filter it applies to the visible
  // (matching) endpoints only, otherwise to all endpoints.
  const toggleAllEndpoints = () => {
    const next = new Set(
      pendingEndpointSelectionRef.current ??
        server.selectedProxyEndpointIds ??
        [],
    );
    if (anyVisibleSelected) {
      visibleEndpoints.forEach((e) => next.delete(e.id));
    } else {
      visibleEndpoints.forEach((e) => next.add(e.id));
    }
    dispatchSelection(next);
  };

  const masterToggleTooltip = normalizedFilter
    ? anyVisibleSelected
      ? "Clear selection of matching endpoints"
      : `Select all ${visibleEndpoints.length} matching endpoints`
    : anyVisibleSelected
      ? "Clear endpoint selection"
      : "Select all endpoints";

  return (
    <Card className="flex flex-1 flex-col p-0">
      <div className="flex items-center justify-between gap-3 rounded px-2 py-2 hover:bg-gray-50 hover:bg-opacity-5">
        <button
          type="button"
          className="text-foreground flex flex-1 cursor-pointer items-center gap-3 border-none bg-transparent p-0 text-left"
          onClick={onToggleSection}
          aria-expanded={isExpanded}
        >
          <ChevronDownIcon
            className={`text-description h-3 w-3 transition-transform ${isExpanded ? "rotate-180" : ""}`}
          />
          <div className="flex items-center gap-2">
            <ServerIcon className="h-4 w-4 flex-shrink-0" />
            <span className="text-sm font-semibold">Proxy Endpoints</span>
            <div className="flex h-5 min-w-5 items-center justify-center rounded-md bg-gray-600 px-1 text-xs font-medium text-white">
              {badgeText}
            </div>
          </div>
        </button>
        <ToolTip content={masterToggleTooltip}>
          <div>
            <Switch
              isToggled={anyVisibleSelected}
              onToggle={toggleAllEndpoints}
              text=""
              size={10}
              disabled={visibleEndpoints.length === 0}
            />
          </div>
        </ToolTip>
      </div>

      {isExpanded && (
        <div className="mt-3 space-y-1 pl-2">
          <div className="pr-2">
            <div className="border-command-border bg-vsc-input-background focus-within:border-border-focus focus-within:ring-border-focus flex w-full flex-row overflow-hidden rounded-md border border-solid focus-within:ring-1">
              <input
                type="text"
                value={endpointFilter}
                onChange={(e) => setEndpointFilter(e.target.value)}
                placeholder="Filter endpoints..."
                className="text-vsc-foreground flex-1 border-none bg-inherit px-1.5 py-1 text-xs outline-none ring-0 focus:border-none focus:outline-none focus:ring-0"
              />
            </div>
          </div>
          {visibleEndpoints.map((endpoint) => (
            <div
              key={endpoint.id}
              className="flex flex-row items-center justify-between gap-2 rounded px-2 py-2 hover:bg-gray-50 hover:bg-opacity-5"
            >
              <div className="flex min-w-0 flex-col gap-1">
                <span className="line-clamp-1 break-all text-sm">
                  {endpoint.id}
                </span>
                {endpoint.name && endpoint.name !== endpoint.id && (
                  <span className="text-description line-clamp-3 text-sm">
                    {endpoint.name}
                  </span>
                )}
              </div>
              <div className="flex flex-shrink-0 items-center gap-2">
                <span className="rounded bg-gray-600 px-1.5 py-0.5 text-xs text-white">
                  {endpoint.apiType}
                </span>
                <Switch
                  isToggled={selectedIds.has(endpoint.id)}
                  onToggle={() => toggleEndpoint(endpoint.id)}
                  size={10}
                  text=""
                />
              </div>
            </div>
          ))}
          {visibleEndpoints.length === 0 && (
            <div className="px-2 text-xs italic text-gray-500">
              No endpoints match the filter
            </div>
          )}
          <div className="text-description-muted text-2xs px-2 pb-2 pt-1 italic">
            Endpoints with unsupported API types never become models; they stay
            listed and toggleable.
          </div>
        </div>
      )}
    </Card>
  );
}

function MCPServerPreview({
  server,
  serverFromYaml,
  allToolsOff,
  duplicateDetection,
}: MCPServerStatusProps) {
  const [expandedSections, setExpandedSections] = useState<{
    [key: string]: boolean;
  }>({});
  const ideMessenger = useContext(IdeMessengerContext);
  const config = useAppSelector((store) => store.config.config);
  const editBlock = useEditBlock();

  const dispatch = useAppDispatch();
  const updateMCPServerStatus = (status: MCPServerStatus["status"]) => {
    // optimistic config update
    dispatch(
      updateConfig({
        ...config,
        mcpServerStatuses: config.mcpServerStatuses.map((s) =>
          s.id === server.id
            ? {
                ...s,
                status,
              }
            : s,
        ),
      }),
    );
  };

  const onAuthenticate = async () => {
    if ("url" in server) {
      updateMCPServerStatus("authenticating");
      await ideMessenger.request("mcp/startAuthentication", {
        serverId: server.id,
        serverUrl: server.url,
      });
    }
  };

  const onRemoveAuth = async () => {
    if ("url" in server) {
      updateMCPServerStatus("authenticating");
      await ideMessenger.request("mcp/removeAuthentication", {
        serverId: server.id,
        serverUrl: server.url,
      });
    }
  };

  const onRefresh = async () => {
    updateMCPServerStatus("connecting");
    if (server.status === "disabled") {
      await ideMessenger.request("mcp/setServerEnabled", {
        id: server.id,
        enabled: true,
      });
    } else {
      await ideMessenger.request("mcp/reloadServer", {
        id: server.id,
      });
    }
  };

  const onDisconnect = async () => {
    updateMCPServerStatus("disabled");
    dispatch(
      updateConfig({
        ...config,
        tools: config.tools.filter((tool) => tool.group !== server.id),
      }),
    );
    await ideMessenger.request("mcp/setServerEnabled", {
      id: server.id,
      enabled: false,
    });
  };

  const toggleSection = (section: string) => {
    setExpandedSections((prev) => ({
      ...prev,
      [section]: !prev[section],
    }));
  };

  const ResourceRow = ({
    title,
    items,
    icon,
    sectionKey,
  }: {
    title: string;
    items:
      | MCPServerStatus["prompts"]
      | MCPServerStatus["resources"]
      | MCPServerStatus["resourceTemplates"];
    icon: React.ReactNode;
    sectionKey: string;
  }) => {
    const isExpanded = expandedSections[sectionKey];
    const hasItems = items.length > 0;

    return (
      <div>
        <div
          className="mx-2 flex cursor-pointer items-center justify-between rounded hover:bg-gray-50 hover:bg-opacity-5"
          onClick={() => toggleSection(sectionKey)}
        >
          <div className="flex items-center gap-3">
            <ChevronDownIcon
              className={`text-description h-3 w-3 transition-transform ${isExpanded ? "rotate-180" : ""}`}
            />
            <div className="flex items-center gap-2">
              {icon}
              <span className="text-sm">{title}</span>
              <div className="flex h-5 w-5 items-center justify-center rounded-md bg-gray-600 px-0.5 text-xs font-medium text-white">
                {items.length}
              </div>
            </div>
          </div>
        </div>

        {isExpanded && (
          <div className="mx-2 my-2 mb-3">
            {hasItems ? (
              <div className="space-y-1">
                {items.map((item, idx) => {
                  return (
                    <div
                      key={idx}
                      className="text-description rounded bg-gray-50 bg-opacity-5 px-2 py-1 text-xs"
                    >
                      <code>{item.name}</code>
                      {item.description && (
                        <div className="mt-1 text-xs text-gray-500">
                          {item.description}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="text-xs italic text-gray-500">
                No {title.toLowerCase()} available
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="">
      <div className="flex items-center justify-between py-1">
        <div className="flex items-center gap-3">
          <div className="flex-1">
            <div className="flex items-center gap-3">
              <h3 className="my-0 text-sm font-medium">{server.name}</h3>
              <ToolTip content={ServerStatusTooltip[server.status] ?? "Error"}>
                <div
                  className={`h-2 w-2 flex-shrink-0 rounded-full ${ServerStatusColor[server.status] ?? "bg-error"}`}
                />
              </ToolTip>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1">
          {server.isProtectedResource &&
            "url" in server &&
            server.status !== "connected" && (
              <ToolTip
                content={
                  server.status === "error"
                    ? "Authenticate"
                    : server.status === "authenticating"
                      ? "Authenticating..."
                      : "Remove authentication"
                }
              >
                <Button
                  onClick={
                    server.status === "error"
                      ? onAuthenticate
                      : server.status === "authenticating"
                        ? undefined
                        : onRemoveAuth
                  }
                  variant="ghost"
                  size="sm"
                  className="text-description-muted hover:enabled:text-foreground my-0 h-6 w-6 p-0 pt-0.5"
                  disabled={server.status === "authenticating"}
                >
                  {server.status === "authenticating" ? (
                    <GlobeAltIcon className="animate-spin-slow h-4 w-4 flex-shrink-0" />
                  ) : (
                    <UserCircleIcon className="h-4 w-4 flex-shrink-0" />
                  )}
                </Button>
              </ToolTip>
            )}
          <Listbox>
            <ListboxButton>
              <EllipsisVerticalIcon className="h-4 w-4 flex-shrink-0" />
            </ListboxButton>
            <ListboxOptions className="min-w-fit" anchor="bottom end">
              {server.isProtectedResource && server.status === "connected" && (
                <ListboxOption
                  value="remove auth"
                  onClick={onRemoveAuth}
                  className="justify-start gap-x-1.5"
                >
                  <UserCircleIcon className="h-4 w-4 flex-shrink-0" /> Logout
                </ListboxOption>
              )}

              <ListboxOption
                value="edit mcp"
                className="justify-start gap-x-1.5"
                onClick={() =>
                  editBlock(
                    serverFromYaml && "uses" in serverFromYaml
                      ? serverFromYaml.uses
                      : undefined,
                    server.sourceFile,
                  )
                }
              >
                <PencilIcon
                  className={
                    "h-3.5 w-3.5 flex-shrink-0 cursor-pointer text-gray-400 text-inherit hover:brightness-125"
                  }
                />
                Edit
              </ListboxOption>

              {server.status === "connected" && (
                <ListboxOption
                  value="disconnect"
                  onClick={onDisconnect}
                  className="justify-start gap-x-1.5"
                >
                  <StopCircleIcon className="h-4 w-4 flex-shrink-0" />{" "}
                  Disconnect
                </ListboxOption>
              )}

              {server.status !== "connecting" && (
                <ListboxOption
                  value="reconnect"
                  onClick={onRefresh}
                  className="justify-start gap-x-1.5"
                >
                  {server.status === "disabled" ? (
                    <PlayCircleIcon className="h-4 w-4 flex-shrink-0" />
                  ) : (
                    <ArrowPathIcon className="h-4 w-4 flex-shrink-0" />
                  )}
                  Reload
                </ListboxOption>
              )}
            </ListboxOptions>
          </Listbox>
        </div>
      </div>

      {/* Individual resource rows */}
      <div className="mt-1">
        <ToolPoliciesGroup
          showIcon={true}
          groupName={server.id}
          displayName={"Tools"}
          allToolsOff={allToolsOff}
          duplicateDetection={duplicateDetection}
        />
        {server.prompts.length > 0 && (
          <ResourceRow
            title="Prompts"
            items={server.prompts}
            icon={
              <CommandLineIcon className="text-description h-4 w-4 flex-shrink-0" />
            }
            sectionKey={`${server.id}-prompts`}
          />
        )}
        {(server.resources.length > 0 ||
          server.resourceTemplates.length > 0) && (
          <ResourceRow
            title="Resources"
            items={[...server.resources, ...server.resourceTemplates]}
            icon={
              <CircleStackIcon className="text-description h-4 w-4 flex-shrink-0" />
            }
            sectionKey={`${server.id}-resources`}
          />
        )}
        {server.proxyCapabilities?.proxy === true &&
          (server.proxyEndpoints?.length ?? 0) > 0 && (
            <ProxyEndpointsSection
              server={server}
              isExpanded={expandedSections[`${server.id}-proxy-endpoints`]}
              onToggleSection={() =>
                toggleSection(`${server.id}-proxy-endpoints`)
              }
            />
          )}
      </div>

      {/* Error display below expandable section */}
      {server.errors && server.errors.length > 0 && (
        <div className="mt-3 space-y-2">
          {server.errors.map((error, errorIndex) => (
            <Alert
              key={errorIndex}
              type="error"
              size="sm"
              className="cursor-pointer transition-all hover:underline"
              onClick={() =>
                void ideMessenger.ide.showVirtualFile(server.name, error)
              }
            >
              <span className="text-xs">
                {error.length > 150 ? error.substring(0, 150) + "..." : error}
              </span>
            </Alert>
          ))}
        </div>
      )}

      {server.infos && server.infos.length > 0 && (
        <div className="mt-3 space-y-2">
          {server.infos.map((info, infoIndex) => (
            <Alert
              key={infoIndex}
              type="info"
              size="sm"
              className="transition-all"
              onClick={() =>
                void ideMessenger.ide.showVirtualFile(server.name, info)
              }
            >
              <span
                className="text-xs"
                dangerouslySetInnerHTML={{ __html: info }}
              />
            </Alert>
          ))}
        </div>
      )}
    </div>
  );
}

export function ToolsSection() {
  const availableTools = useAppSelector((state) => state.config.config.tools);

  const mode = useAppSelector((store) => store.session.mode);
  const servers = useAppSelector(
    (store) => store.config.config.mcpServerStatuses,
  );
  const { selectedProfile } = useAuth();
  const ideMessenger = useContext(IdeMessengerContext);
  const disableMcp = false;

  const duplicateDetection = useMemo(() => {
    const counts: Record<string, number> = {};
    availableTools.forEach((tool) => {
      if (counts[tool.function.name]) {
        counts[tool.function.name] = counts[tool.function.name] + 1;
      } else {
        counts[tool.function.name] = 1;
      }
    });
    return Object.fromEntries(
      Object.entries(counts).map(([k, v]) => [k, v > 1]),
    );
  }, [availableTools]);

  const mergedBlocks = useMemo(() => {
    const parsed = selectedProfile?.rawYaml
      ? parseConfigYaml(selectedProfile?.rawYaml ?? "")
      : undefined;

    // Create a map of YAML servers keyed by name for stable matching
    const yamlServersByName = new Map(
      parsed?.mcpServers
        ?.filter(
          (server): server is NonNullable<typeof server> & { name: string } =>
            server != null && "name" in server,
        )
        .map((server) => [server.name, server]) ?? [],
    );

    return (servers ?? []).map((doc: MCPServerStatus) => ({
      block: doc,
      blockFromYaml: yamlServersByName.get(doc.name),
    }));
  }, [servers, selectedProfile]);

  const handleAddMcpServer = () => {
    void ideMessenger.request("config/addLocalWorkspaceBlock", {
      blockType: "mcpServers",
    });
  };

  const allToolsOff = useMemo(() => {
    return mode === "chat";
  }, [mode]);

  const availableToolsMessage =
    mode === "chat"
      ? "All tools disabled in Chat, switch to Plan or Agent mode to use tools"
      : mode === "plan"
        ? "Read-only tools available in Plan mode"
        : "";

  return (
    <>
      <ConfigHeader
        title="Tools"
        subtext="Manage MCP servers and tool policies"
        className="mb-2"
      />
      {!!availableToolsMessage && (
        <div className="mb-4">
          <Alert type="info" size="sm">
            <span className="text-2xs italic">{availableToolsMessage}</span>
          </Alert>
        </div>
      )}
      <div className="mb-4 space-y-6">
        <ToolPoliciesGroup
          showIcon={false}
          groupName={BUILT_IN_GROUP_NAME}
          displayName={"Built-in Tools"}
          allToolsOff={allToolsOff}
          duplicateDetection={duplicateDetection}
        />
        <ConfigHeader
          className="pr-2"
          title="MCP Servers"
          variant="sm"
          onAddClick={handleAddMcpServer}
          addButtonTooltip="Add MCP server"
          showAddButton={!disableMcp}
        />
        {disableMcp ? (
          <Card>
            <EmptyState message="MCP servers are disabled in your organization" />
          </Card>
        ) : (
          <>
            {mode === "chat" && (
              <Alert type="info" size="sm">
                <span className="text-2xs italic">
                  All MCPs are disabled in Chat, switch to Plan or Agent mode to
                  use MCPs
                </span>
              </Alert>
            )}
            {mergedBlocks.length > 0 ? (
              mergedBlocks.map(({ block, blockFromYaml }) => (
                <MCPServerPreview
                  key={block.name}
                  server={block}
                  serverFromYaml={blockFromYaml}
                  allToolsOff={allToolsOff}
                  duplicateDetection={duplicateDetection}
                />
              ))
            ) : (
              <Card>
                <EmptyState message="No MCP servers configured. Click the + button to add your first server." />
              </Card>
            )}
          </>
        )}
      </div>
    </>
  );
}
