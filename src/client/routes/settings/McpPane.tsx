import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  FileJson,
  KeyRound,
  LogOut,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Trash2,
  X
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { InlineError } from "@/components/ViewState";
import { Skeleton } from "@/components/ui/skeleton";
import { confirmAction } from "@/components/confirm-action";
import { api } from "@/lib/api-paths";
import { readJson } from "@/lib/api-json";
import { formatRelativeTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { errorText } from "@shared/error-text";
import {
  DEFAULT_MCP_SCOPES,
  DEFAULT_MCP_TIMEOUT_MS,
  MAX_MCP_CALLBACK_PORT,
  MCP_SCOPES,
  MIN_MCP_CALLBACK_PORT,
  isValidHttpUrl,
  type McpAuthPatchConfig,
  type McpImportResponseDto,
  type McpKeyValueEntryDto,
  type McpKeyValuePatchEntry,
  type McpOAuthCancelResponseDto,
  type McpOAuthSessionStatusDto,
  type McpOAuthStartResponseDto,
  type McpScope,
  type McpServerDto,
  type McpServerPatchInput,
  type McpServersResponseDto,
  type McpServerTestResponseDto,
  type McpServerWriteInput,
  type McpTransport
} from "@shared/mcp";
import { SettingsSection } from "./SettingsSection";
import { TextField } from "./settings-fields";

const SCOPE_LABELS: Record<McpScope, string> = {
  personal: "Personal",
  manager: "Managers",
  worker: "Workers"
};

const IMPORT_PLACEHOLDER = `{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/dir"]
    },
    "docs": {
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer {{secret:docs_token}}"
      }
    }
  }
}`;

type Mode =
  | { kind: "idle" }
  | { kind: "add" }
  | { kind: "edit"; server: McpServerDto }
  | { kind: "import" };

interface KvRowState {
  id: number;
  key: string;
  value: string;
  sensitive: boolean;
  /** True when editing a pre-existing sensitive entry whose raw value is masked on the server. */
  keepExisting: boolean;
}

type McpServerFormPayload = Omit<McpServerWriteInput, "auth"> & {
  auth?: McpAuthPatchConfig;
};

interface ActiveMcpOAuthSession {
  serverId: string;
  serverName: string;
  requestId: string;
  url: string;
  redirectUri: string;
  opened: boolean;
  startedSseEpoch: number;
  submittingCallback: boolean;
  cancelling: boolean;
  finishing: boolean;
  callbackError: string | null;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Custom external MCP servers (`stdio` and Streamable HTTP). */
export function McpPane() {
  const [servers, setServers] = useState<McpServerDto[] | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [mode, setMode] = useState<Mode>({ kind: "idle" });
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [testingIds, setTestingIds] = useState<Set<string>>(() => new Set());
  const [oauthSession, setOAuthSession] = useState<ActiveMcpOAuthSession | null>(null);
  const busyIdsRef = useRef<Set<string>>(new Set());
  const oauthSessionRef = useRef<ActiveMcpOAuthSession | null>(null);
  const oauthPollControllerRef = useRef<AbortController | null>(null);
  const oauthStartSeqRef = useRef(0);
  const mutationEpochRef = useRef(0);
  const sseEpochRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      oauthPollControllerRef.current?.abort();
      oauthPollControllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const onMcpServersChanged = () => {
      sseEpochRef.current += 1;
      setAttempt((n) => n + 1);
    };
    window.addEventListener("mandate:mcp-servers-changed", onMcpServersChanged);
    return () => window.removeEventListener("mandate:mcp-servers-changed", onMcpServersChanged);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const epoch = mutationEpochRef.current;
    fetch(api.settingsMcp, { signal: controller.signal })
      .then((res) => readJson<McpServersResponseDto>(res))
      .then(
        (next) => {
          if (mutationEpochRef.current !== epoch) {
            setAttempt((n) => n + 1);
            return;
          }
          setServers(next.servers);
          setMode((prev) =>
            prev.kind === "edit" && !next.servers.some((s) => s.id === prev.server.id)
              ? { kind: "idle" }
              : prev
          );
          setError("");
        },
        (err: unknown) => {
          if ((err as Error)?.name !== "AbortError") setError(errorText(err));
        }
      );
    return () => controller.abort();
  }, [attempt]);

  if (error && !servers) {
    return (
      <InlineError detail={error} onRetry={() => { setError(""); setAttempt((n) => n + 1); }}>
        Couldn&apos;t load MCP servers.
      </InlineError>
    );
  }
  if (!servers) return <McpSkeleton />;

  const replaceServer = (updated: McpServerDto, startedSseEpoch?: number) => {
    if (startedSseEpoch !== undefined && sseEpochRef.current !== startedSseEpoch) {
      setAttempt((n) => n + 1);
      return;
    }
    mutationEpochRef.current += 1;
    setServers((prev) => (prev ? prev.map((s) => (s.id === updated.id ? updated : s)) : [updated]));
  };

  /** Serializes all actions on a given server row by locking its controls while one request is in flight. */
  const runForServer = async (serverId: string, fn: () => Promise<void>) => {
    if (busyIdsRef.current.has(serverId)) return;
    busyIdsRef.current.add(serverId);
    setBusyIds(new Set(busyIdsRef.current));
    try {
      await fn();
    } finally {
      busyIdsRef.current.delete(serverId);
      setBusyIds(new Set(busyIdsRef.current));
    }
  };

  const patchServer = (server: McpServerDto, patch: McpServerPatchInput) =>
    runForServer(server.id, async () => {
      const startedSseEpoch = sseEpochRef.current;
      try {
        const res = await readJson<{ server?: McpServerDto; servers: McpServerDto[] }>(
          await fetch(api.settingsMcpServer(server.id), {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(patch)
          })
        );
        const updated = res.server ?? res.servers.find((s) => s.id === server.id);
        if (updated) replaceServer(updated, startedSseEpoch);
      } catch (err) {
        toast.error(errorText(err));
      }
    });

  const toggleEnabled = (server: McpServerDto, enabled: boolean) => {
    void patchServer(server, { enabled });
  };

  const toggleTool = (server: McpServerDto, toolName: string, enabled: boolean) => {
    const disabledSet = new Set(server.disabledTools);
    if (enabled) disabledSet.delete(toolName);
    else disabledSet.add(toolName);
    void patchServer(server, { disabledTools: [...disabledSet] });
  };

  const testServer = (server: McpServerDto) =>
    runForServer(server.id, async () => {
      const startedSseEpoch = sseEpochRef.current;
      setTestingIds((prev) => new Set(prev).add(server.id));
      try {
        const res = await readJson<McpServerTestResponseDto>(
          await fetch(api.settingsMcpTest(server.id), { method: "POST" })
        );
        replaceServer(res.server, startedSseEpoch);
        if (res.ok) {
          toast.success(`${server.name}: connected (${res.toolCount} ${res.toolCount === 1 ? "tool" : "tools"}, ${res.latencyMs}ms).`);
          setExpandedId(server.id);
        } else {
          toast.error(res.error ?? `${server.name}: connection test failed.`);
        }
      } catch (err) {
        toast.error(errorText(err));
      } finally {
        setTestingIds((prev) => {
          const next = new Set(prev);
          next.delete(server.id);
          return next;
        });
      }
    });

  const removeServer = async (server: McpServerDto) => {
    if (busyIdsRef.current.has(server.id)) return;
    if (
      !(await confirmAction({
        title: `Delete MCP server "${server.name}"?`,
        description: "Active connections are closed and agents will no longer see tools from this server.",
        confirmLabel: "Delete"
      }))
    ) {
      return;
    }
    await runForServer(server.id, async () => {
      const startedSseEpoch = sseEpochRef.current;
      try {
        await readJson<McpServersResponseDto>(
          await fetch(api.settingsMcpServer(server.id), { method: "DELETE" })
        );
        if (sseEpochRef.current !== startedSseEpoch) {
          setAttempt((n) => n + 1);
        } else {
          mutationEpochRef.current += 1;
          setServers((prev) => (prev ? prev.filter((s) => s.id !== server.id) : []));
        }
        setMode((curr) => (curr.kind === "edit" && curr.server.id === server.id ? { kind: "idle" } : curr));
        setExpandedId((curr) => (curr === server.id ? null : curr));
        toast.success(`Deleted ${server.name}.`);
      } catch (err) {
        toast.error(errorText(err));
      }
    });
  };

  const setActiveOAuthSession = (
    next: ActiveMcpOAuthSession | null | ((curr: ActiveMcpOAuthSession | null) => ActiveMcpOAuthSession | null)
  ) => {
    const resolved = typeof next === "function" ? next(oauthSessionRef.current) : next;
    oauthSessionRef.current = resolved;
    if (mountedRef.current) setOAuthSession(resolved);
  };

  const stopOAuthPolling = () => {
    oauthPollControllerRef.current?.abort();
    oauthPollControllerRef.current = null;
  };

  const applyOAuthTerminalStatus = (requestId: string, serverName: string, status: McpOAuthSessionStatusDto) => {
    const active = oauthSessionRef.current;
    if (active?.requestId !== requestId) return;
    stopOAuthPolling();
    setActiveOAuthSession(null);
    if (status.status === "authenticated") {
      replaceServer(status.server, active.startedSseEpoch);
      if (status.server.cachedTools.length > 0) {
        setExpandedId(status.server.id);
      }
      toast.success(`Signed in to ${serverName}.`);
    } else if (status.status === "failed" && !status.cancelled) {
      toast.error(status.error || `OAuth sign-in failed for ${serverName}.`);
    }
  };

  const beginOAuthPolling = (requestId: string, serverName: string) => {
    stopOAuthPolling();
    const controller = new AbortController();
    oauthPollControllerRef.current = controller;

    void (async () => {
      const deadline = Date.now() + 5 * 60_000;
      while (Date.now() < deadline && !controller.signal.aborted) {
        await abortableDelay(1200, controller.signal);
        if (controller.signal.aborted || oauthSessionRef.current?.requestId !== requestId) return;
        try {
          const res = await fetch(api.settingsMcpOAuthStatus(requestId), { signal: controller.signal });
          if (controller.signal.aborted || oauthSessionRef.current?.requestId !== requestId) return;
          if (res.status === 404) {
            stopOAuthPolling();
            setActiveOAuthSession(null);
            toast.error("OAuth sign-in session expired.");
            return;
          }
          const status = await readJson<McpOAuthSessionStatusDto>(res);
          if (status.status !== "pending") {
            applyOAuthTerminalStatus(requestId, serverName, status);
            return;
          }
        } catch (err) {
          if (controller.signal.aborted || oauthSessionRef.current?.requestId !== requestId) return;
          const curr = oauthSessionRef.current;
          if (curr?.submittingCallback || curr?.cancelling) continue;
          stopOAuthPolling();
          setActiveOAuthSession(null);
          toast.error(errorText(err));
          return;
        }
      }
    })();
  };

  const startOAuth = (server: McpServerDto) =>
    runForServer(server.id, async () => {
      const attemptSeq = ++oauthStartSeqRef.current;
      const startedSseEpoch = sseEpochRef.current;
      const previous = oauthSessionRef.current;
      if (previous && previous.serverId !== server.id) {
        stopOAuthPolling();
        setActiveOAuthSession(null);
        void fetch(api.settingsMcpOAuthCancel, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ requestId: previous.requestId })
        }).catch(() => {});
      }

      try {
        const res = await readJson<McpOAuthStartResponseDto>(
          await fetch(api.settingsMcpOAuthStart(server.id), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ openBrowser: true })
          })
        );
        // Ignore superseded start responses when another server's sign-in began meanwhile.
        if (!mountedRef.current || oauthStartSeqRef.current !== attemptSeq) {
          void fetch(api.settingsMcpOAuthCancel, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ requestId: res.requestId })
          }).catch(() => {});
          return;
        }
        if (!res.opened && isValidHttpUrl(res.url) && typeof window !== "undefined") {
          window.open(res.url, "_blank", "noopener,noreferrer");
        }
        setActiveOAuthSession({
          serverId: server.id,
          serverName: server.name,
          requestId: res.requestId,
          url: res.url,
          redirectUri: res.redirectUri,
          opened: res.opened,
          startedSseEpoch,
          submittingCallback: false,
          cancelling: false,
          finishing: false,
          callbackError: null
        });
        beginOAuthPolling(res.requestId, server.name);
      } catch (err) {
        if (mountedRef.current && oauthStartSeqRef.current === attemptSeq) {
          toast.error(errorText(err));
        }
      }
    });

  const completeOAuthCallback = async (callbackUrl: string) => {
    const current = oauthSessionRef.current;
    if (!current || current.submittingCallback) return;
    const trimmed = callbackUrl.trim();
    if (!trimmed) {
      setActiveOAuthSession((curr) =>
        curr && curr.requestId === current.requestId
          ? { ...curr, callbackError: "Paste the full redirect URL from your browser's address bar." }
          : curr
      );
      return;
    }

    setActiveOAuthSession((curr) =>
      curr && curr.requestId === current.requestId
        ? { ...curr, submittingCallback: true, callbackError: null }
        : curr
    );
    try {
      const status = await readJson<McpOAuthSessionStatusDto>(
        await fetch(api.settingsMcpOAuthComplete, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ requestId: current.requestId, callbackUrl: trimmed })
        })
      );
      if (status.status !== "pending") {
        applyOAuthTerminalStatus(current.requestId, current.serverName, status);
      } else {
        setActiveOAuthSession((curr) =>
          curr && curr.requestId === current.requestId
            ? { ...curr, submittingCallback: false }
            : curr
        );
      }
    } catch (err) {
      setActiveOAuthSession((curr) =>
        curr && curr.requestId === current.requestId
          ? { ...curr, submittingCallback: false, callbackError: errorText(err) }
          : curr
      );
    }
  };

  const cancelOAuth = async () => {
    const current = oauthSessionRef.current;
    if (!current || current.cancelling) return;
    setActiveOAuthSession((curr) =>
      curr && curr.requestId === current.requestId ? { ...curr, cancelling: true, callbackError: null } : curr
    );
    try {
      const res = await readJson<McpOAuthCancelResponseDto>(
        await fetch(api.settingsMcpOAuthCancel, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ requestId: current.requestId })
        })
      );
      if (oauthSessionRef.current?.requestId !== current.requestId) return;
      if (res.cancelled || res.notFound) {
        stopOAuthPolling();
        setActiveOAuthSession(null);
        return;
      }
      if (res.status && res.status.status !== "pending") {
        applyOAuthTerminalStatus(current.requestId, current.serverName, res.status);
        return;
      }
      setActiveOAuthSession((curr) =>
        curr && curr.requestId === current.requestId
          ? { ...curr, cancelling: false, finishing: true }
          : curr
      );
    } catch (err) {
      setActiveOAuthSession((curr) =>
        curr && curr.requestId === current.requestId
          ? { ...curr, cancelling: false, callbackError: errorText(err) }
          : curr
      );
    }
  };

  const logoutOAuth = async (server: McpServerDto) => {
    if (busyIdsRef.current.has(server.id)) return;
    if (
      !(await confirmAction({
        title: `Sign out of "${server.name}"?`,
        description: "Stored OAuth tokens will be removed and active MCP connections will close.",
        confirmLabel: "Sign out"
      }))
    ) {
      return;
    }
    await runForServer(server.id, async () => {
      const startedSseEpoch = sseEpochRef.current;
      try {
        const res = await readJson<{ server?: McpServerDto; servers: McpServerDto[] }>(
          await fetch(api.settingsMcpOAuthLogout(server.id), { method: "POST" })
        );
        const updated = res.server ?? res.servers.find((s) => s.id === server.id);
        if (updated) replaceServer(updated, startedSseEpoch);
        toast.success(`Signed out of ${server.name}.`);
      } catch (err) {
        toast.error(errorText(err));
      }
    });
  };

  const saveNewServer = async (payload: McpServerFormPayload, name: string) => {
    const startedSseEpoch = sseEpochRef.current;
    const res = await readJson<{ server?: McpServerDto; servers: McpServerDto[] }>(
      await fetch(api.settingsMcp, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      })
    );
    const created = res.server ?? res.servers.at(-1);
    if (!created) {
      throw new Error("Server response did not include the saved MCP server.");
    }
    if (sseEpochRef.current !== startedSseEpoch) {
      setAttempt((n) => n + 1);
    } else {
      mutationEpochRef.current += 1;
      setServers((prev) => {
        const base = prev ?? [];
        return base.some((s) => s.id === created.id) ? base : [...base, created];
      });
    }
    setMode((curr) => (curr.kind === "add" ? { kind: "idle" } : curr));
    toast.success(`Added ${name}.`);
  };

  const saveEditServer = (serverId: string, payload: McpServerFormPayload, name: string) =>
    runForServer(serverId, async () => {
      const startedSseEpoch = sseEpochRef.current;
      const res = await readJson<{ server?: McpServerDto; servers: McpServerDto[] }>(
        await fetch(api.settingsMcpServer(serverId), {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        })
      );
      const updated = res.server ?? res.servers.find((s) => s.id === serverId);
      if (!updated) {
        throw new Error("Server response did not include the saved MCP server.");
      }
      replaceServer(updated, startedSseEpoch);
      setMode((curr) => (curr.kind === "edit" && curr.server.id === serverId ? { kind: "idle" } : curr));
      toast.success(`Updated ${name}.`);
    });

  const importServers = async (rawJson: string) => {
    const startedSseEpoch = sseEpochRef.current;
    const res = await readJson<McpImportResponseDto>(
      await fetch(api.settingsMcp, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ importJson: rawJson })
      })
    );
    if (sseEpochRef.current !== startedSseEpoch) {
      setAttempt((n) => n + 1);
    } else {
      mutationEpochRef.current += 1;
      setServers((prev) => {
        const base = prev ?? [];
        const existingIds = new Set(base.map((s) => s.id));
        return [...base, ...res.imported.filter((s) => !existingIds.has(s.id))];
      });
    }
    setMode((curr) => (curr.kind === "import" ? { kind: "idle" } : curr));
    const n = res.imported.length;
    toast.success(`Imported ${n} MCP ${n === 1 ? "server" : "servers"}.`);
  };

  const enabledCount = servers.filter((s) => s.enabled).length;

  return (
    <div className="flex flex-col gap-3">
      <p data-slot="mcp-intro" className="px-1 text-xs leading-relaxed text-muted-foreground">
        Connect external <code className="font-mono">stdio</code> or Streamable HTTP MCP servers. Agents only receive
        the <code className="font-mono">mcp</code> tool when at least one server is enabled for their scope. Use{" "}
        <code className="font-mono">{"{{secret:name}}"}</code> in environment variables or headers to inject values from
        Mandate Secrets without exposing them to models.
      </p>

      <SettingsSection
        anchor="mcp-servers"
        title="MCP servers"
        titleMeta={
          servers.length > 0 ? (
            <span className="num text-2xs text-faint">
              {enabledCount} / {servers.length} enabled
            </span>
          ) : undefined
        }
        rows
        headerSlot={
          <div className="flex items-center gap-1.5">
            <Button
              variant="outline"
              size="xs"
              disabled={mode.kind === "import"}
              onClick={() => setMode({ kind: "import" })}
            >
              <FileJson className="size-3.5" aria-hidden />
              Import JSON
            </Button>
            <Button
              variant="outline"
              size="xs"
              disabled={mode.kind === "add"}
              onClick={() => setMode({ kind: "add" })}
            >
              <Plus className="size-3.5" aria-hidden />
              Add server
            </Button>
          </div>
        }
      >
        {mode.kind === "import" && (
          <ImportMcpForm
            onCancel={() => setMode({ kind: "idle" })}
            onImport={importServers}
          />
        )}

        {mode.kind === "add" && (
          <McpServerForm
            initial={null}
            onCancel={() => setMode({ kind: "idle" })}
            onSubmit={saveNewServer}
          />
        )}

        {servers.length === 0 && mode.kind === "idle" ? (
          <div data-slot="mcp-empty" className="px-4 py-8 text-center text-sm text-muted-foreground">
            No MCP servers configured. Add a server or import an <code className="font-mono text-xs">mcpServers</code> JSON config.
          </div>
        ) : (
          servers.map((server) => (
            <McpServerRow
              key={server.id}
              server={server}
              editing={mode.kind === "edit" && mode.server.id === server.id}
              expanded={expandedId === server.id}
              busy={busyIds.has(server.id)}
              testing={testingIds.has(server.id)}
              oauthSession={oauthSession?.serverId === server.id ? oauthSession : null}
              onToggleExpand={() => setExpandedId((curr) => (curr === server.id ? null : server.id))}
              onToggleEnabled={(enabled) => toggleEnabled(server, enabled)}
              onToggleTool={(toolName, enabled) => toggleTool(server, toolName, enabled)}
              onTest={() => void testServer(server)}
              onStartOAuth={() => void startOAuth(server)}
              onCompleteOAuth={(callbackUrl) => void completeOAuthCallback(callbackUrl)}
              onCancelOAuth={() => void cancelOAuth()}
              onLogoutOAuth={() => void logoutOAuth(server)}
              onEdit={() => setMode({ kind: "edit", server })}
              onCancelEdit={() => setMode({ kind: "idle" })}
              onSubmitEdit={(payload, name) => saveEditServer(server.id, payload, name)}
              onDelete={() => void removeServer(server)}
            />
          ))
        )}
      </SettingsSection>
    </div>
  );
}

function McpServerRow({
  server,
  editing,
  expanded,
  busy,
  testing,
  oauthSession,
  onToggleExpand,
  onToggleEnabled,
  onToggleTool,
  onTest,
  onStartOAuth,
  onCompleteOAuth,
  onCancelOAuth,
  onLogoutOAuth,
  onEdit,
  onCancelEdit,
  onSubmitEdit,
  onDelete
}: {
  server: McpServerDto;
  editing: boolean;
  expanded: boolean;
  busy: boolean;
  testing: boolean;
  oauthSession: ActiveMcpOAuthSession | null;
  onToggleExpand: () => void;
  onToggleEnabled: (enabled: boolean) => void;
  onToggleTool: (toolName: string, enabled: boolean) => void;
  onTest: () => void;
  onStartOAuth: () => void;
  onCompleteOAuth: (callbackUrl: string) => void;
  onCancelOAuth: () => void;
  onLogoutOAuth: () => void;
  onEdit: () => void;
  onCancelEdit: () => void;
  onSubmitEdit: (payload: McpServerFormPayload, name: string) => Promise<void>;
  onDelete: () => void;
}) {
  const oauthActive = oauthSession !== null;
  const rowLocked = busy || editing || oauthActive;
  const isOAuth = server.transport === "http" && server.auth.type === "oauth";
  const oauthStatus = server.oauth?.status ?? "unauthenticated";
  const disabledSet = new Set(server.disabledTools);
  const totalTools = server.cachedTools.length;
  const activeTools = server.cachedTools.filter((t) => !disabledSet.has(t.name)).length;

  const targetSummary =
    server.transport === "stdio"
      ? [server.command ?? "", ...(server.args ?? [])].filter(Boolean).join(" ")
      : (server.url ?? "");

  const statusDotClass =
    !server.enabled
      ? "bg-chrome/35"
      : server.status === "connected"
        ? "bg-live"
        : server.status === "error" || server.lastError
          ? "bg-destructive"
          : "bg-chrome/60";

  const statusLabel =
    !server.enabled
      ? "Disabled"
      : server.status === "connected"
        ? "Connected"
        : server.status === "error" || server.lastError
          ? "Error"
          : "Idle";

  return (
    <div
      data-slot="mcp-row"
      data-name={server.name}
      className={cn("group/row px-3.5 py-2.5 transition-colors", !editing && "hover:bg-sel")}
    >
      <div className="flex min-w-0 items-start gap-3">
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={`Toggle tools for ${server.name}`}
          onClick={onToggleExpand}
          className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded text-faint hover:text-foreground"
        >
          {expanded ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
        </button>

        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span
              className={cn("size-2 shrink-0 rounded-full", statusDotClass)}
              title={statusLabel}
              aria-label={statusLabel}
            />
            <span
              data-slot="mcp-server-name"
              className={cn("font-mono text-xs font-semibold", !server.enabled && "text-muted-foreground")}
            >
              {server.name}
            </span>
            <span className="rounded-full border border-border-soft bg-background px-2 py-px font-mono text-2xs text-muted-foreground">
              {server.transport === "http" ? "HTTP" : "stdio"}
            </span>
            {isOAuth && (
              <span
                data-slot="mcp-oauth-badge"
                className={cn(
                  "rounded-full border bg-background px-2 py-px text-2xs font-medium",
                  oauthStatus === "authenticated"
                    ? "border-border-soft text-live"
                    : oauthStatus === "reauth_required" || oauthStatus === "expired"
                      ? "border-destructive/40 text-destructive"
                      : "border-border-soft text-muted-foreground"
                )}
              >
                {oauthStatus === "authenticated"
                  ? "OAuth · Signed in"
                  : oauthStatus === "reauth_required" || oauthStatus === "expired"
                    ? "OAuth · Re-auth required"
                    : "OAuth · Sign in required"}
              </span>
            )}
            <span className="flex flex-wrap items-center gap-1">
              {server.scopes.map((scope) => (
                <span
                  key={scope}
                  className="rounded border border-border-soft/80 bg-background/60 px-1.5 py-px text-2xs text-faint"
                >
                  {SCOPE_LABELS[scope]}
                </span>
              ))}
            </span>
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
            <span className="min-w-0 truncate font-mono text-2xs text-faint" title={targetSummary}>
              {targetSummary}
            </span>
            {server.description && (
              <>
                <span aria-hidden className="text-chrome/60">·</span>
                <span className="min-w-0 truncate text-xs text-muted-foreground">{server.description}</span>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-chrome">
            <button
              type="button"
              onClick={onToggleExpand}
              className="num hover:text-foreground hover:underline"
            >
              {server.lastCheckedAt !== null
                ? `${activeTools} / ${totalTools} ${totalTools === 1 ? "tool" : "tools"}`
                : "Not checked yet"}
            </button>
            {server.lastCheckedAt && (
              <>
                <span aria-hidden>·</span>
                <span>Checked {formatRelativeTime(server.lastCheckedAt)}</span>
              </>
            )}
            {isOAuth && oauthStatus === "authenticated" && !rowLocked && (
              <>
                <span aria-hidden>·</span>
                <button
                  type="button"
                  onClick={onStartOAuth}
                  className="hover:text-foreground hover:underline"
                >
                  Reconnect
                </button>
              </>
            )}
          </div>

          {isOAuth && server.oauth?.lastError && !server.lastError && (
            <p data-slot="mcp-oauth-error" className="mt-0.5 break-words text-xs text-destructive">
              {server.oauth.lastError}
            </p>
          )}

          {server.lastError && (
            <p data-slot="mcp-server-error" className="mt-0.5 break-words text-xs text-destructive">
              {server.lastError}
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
          {isOAuth && oauthStatus !== "authenticated" && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={rowLocked}
              aria-label={`Sign in ${server.name}`}
              onClick={onStartOAuth}
            >
              <KeyRound className="size-3" aria-hidden />
              {oauthStatus === "reauth_required" || oauthStatus === "expired" ? "Reconnect" : "Sign in"}
            </Button>
          )}
          {isOAuth && oauthStatus === "authenticated" && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={`Sign out ${server.name}`}
              title="Sign out (clear OAuth tokens)"
              disabled={rowLocked}
              onClick={onLogoutOAuth}
              className="text-faint group-hover/row:text-muted-foreground hover:text-foreground"
            >
              <LogOut className="size-3.5" aria-hidden />
            </Button>
          )}
          <Switch
            size="sm"
            checked={server.enabled}
            disabled={rowLocked}
            aria-label={`Enable ${server.name}`}
            onCheckedChange={onToggleEnabled}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={`Test ${server.name}`}
            title="Test connection & refresh tools"
            disabled={rowLocked}
            onClick={onTest}
            className="text-faint group-hover/row:text-muted-foreground hover:text-foreground"
          >
            {testing ? <RefreshCw className="size-3.5 animate-spin" aria-hidden /> : <Plug className="size-3.5" aria-hidden />}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={`Edit ${server.name}`}
            title="Edit"
            disabled={rowLocked}
            onClick={onEdit}
            className="text-faint group-hover/row:text-muted-foreground hover:text-foreground"
          >
            <Pencil className="size-3.5" aria-hidden />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={`Delete ${server.name}`}
            title="Delete"
            disabled={rowLocked}
            onClick={onDelete}
            className="text-faint group-hover/row:text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
          >
            <Trash2 className="size-3.5" aria-hidden />
          </Button>
        </div>
      </div>

      {expanded && !editing && (
        <div
          data-slot="mcp-tools-list"
          className="mt-2.5 ml-8 flex flex-col gap-1 rounded-lg border border-border-soft bg-background/60 p-2.5"
        >
          {server.cachedTools.length === 0 ? (
            <div className="flex items-center justify-between gap-2 px-1 py-1 text-xs text-muted-foreground">
              <span>No tools cached yet. Test the connection to fetch available tools.</span>
              <Button variant="outline" size="xs" disabled={rowLocked} onClick={onTest}>
                {testing ? "Testing…" : "Test now"}
              </Button>
            </div>
          ) : (
            server.cachedTools.map((tool) => {
              const isEnabled = !disabledSet.has(tool.name);
              return (
                <div
                  key={tool.name}
                  data-slot="mcp-tool-item"
                  className="flex items-start justify-between gap-3 rounded px-1.5 py-1 hover:bg-sel/60"
                >
                  <div className="min-w-0 flex-1">
                    <div className={cn("font-mono text-xs font-medium", !isEnabled && "text-muted-foreground line-through")}>
                      {tool.name}
                    </div>
                    {tool.description && (
                      <p className="line-clamp-2 text-2xs leading-relaxed text-muted-foreground">
                        {tool.description}
                      </p>
                    )}
                  </div>
                  <Switch
                    size="sm"
                    checked={isEnabled}
                    disabled={rowLocked}
                    aria-label={`Toggle tool ${tool.name}`}
                    onCheckedChange={(checked) => onToggleTool(tool.name, checked)}
                  />
                </div>
              );
            })
          )}
        </div>
      )}

      {oauthSession && !editing && (
        <McpOAuthLoginPanel
          session={oauthSession}
          onComplete={onCompleteOAuth}
          onCancel={onCancelOAuth}
        />
      )}

      {editing && (
        <div className="mt-2.5 rounded-lg border border-border bg-background p-3">
          <McpServerForm
            initial={server}
            onCancel={onCancelEdit}
            onSubmit={onSubmitEdit}
          />
        </div>
      )}
    </div>
  );
}

function McpOAuthLoginPanel({
  session,
  onComplete,
  onCancel
}: {
  session: ActiveMcpOAuthSession;
  onComplete: (callbackUrl: string) => void;
  onCancel: () => void;
}) {
  const [callbackInput, setCallbackInput] = useState("");
  const busy = session.submittingCallback || session.cancelling || session.finishing;

  const copyAuthUrl = () => {
    void navigator.clipboard?.writeText(session.url).then(
      () => toast.success("Copied authorization URL."),
      () => toast.error("Couldn't copy authorization URL.")
    );
  };

  return (
    <div
      data-slot="mcp-oauth-panel"
      className="mt-2.5 ml-8 flex flex-col gap-2.5 rounded-lg border border-border bg-background p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <RefreshCw className="size-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 text-xs font-medium text-foreground">
          {session.finishing
            ? "Finishing OAuth authorization…"
            : "Waiting for browser authorization…"}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => {
              if (isValidHttpUrl(session.url)) {
                window.open(session.url, "_blank", "noopener,noreferrer");
              }
            }}
          >
            <ExternalLink className="size-3" aria-hidden />
            Open link
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={copyAuthUrl}
          >
            <Copy className="size-3" aria-hidden />
            Copy link
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={busy}
            onClick={onCancel}
          >
            {session.cancelling ? "Cancelling…" : "Cancel"}
          </Button>
        </div>
      </div>

      <p className="text-2xs leading-relaxed text-chrome">
        Approve access in your browser. If you are accessing Mandate remotely or in a container and the localhost
        redirect cannot reach this server, paste the final redirect URL from your browser below.
      </p>

      <div className="flex items-center gap-1.5">
        <input
          type="text"
          value={callbackInput}
          aria-label={`OAuth callback URL for ${session.serverName}`}
          placeholder={`${session.redirectUri}?code=...&state=...`}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          disabled={busy}
          onChange={(e) => setCallbackInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && callbackInput.trim() && !busy) {
              e.preventDefault();
              onComplete(callbackInput);
            }
          }}
          className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-2 font-mono text-xs outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/20"
        />
        <Button
          type="button"
          size="xs"
          disabled={!callbackInput.trim() || busy}
          onClick={() => onComplete(callbackInput)}
        >
          {session.submittingCallback ? "Completing…" : "Complete"}
        </Button>
      </div>

      {session.callbackError && (
        <span role="alert" className="text-xs text-destructive">
          {session.callbackError}
        </span>
      )}
    </div>
  );
}

function ImportMcpForm({
  onCancel,
  onImport
}: {
  onCancel: () => void;
  onImport: (rawJson: string) => Promise<void>;
}) {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [raw, setRaw] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  const ready = raw.trim().length > 0 && !saving;

  const submit = async () => {
    if (!ready) return;
    setSaving(true);
    setFailed(null);
    try {
      await onImport(raw);
    } catch (err) {
      const msg = errorText(err);
      if (mountedRef.current) {
        setFailed(msg);
        setSaving(false);
      } else {
        toast.error(msg);
      }
    }
  };

  return (
    <div data-slot="mcp-import" className="flex flex-col gap-3 px-3.5 py-3">
      <label className="flex flex-col gap-1 text-sm">
        <span className="label-micro text-chrome">Paste mcpServers JSON</span>
        <textarea
          rows={8}
          value={raw}
          data-slot="mcp-import-json"
          placeholder={IMPORT_PLACEHOLDER}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => setRaw(e.target.value)}
          className="rounded-md border border-border bg-background px-3 py-2 font-mono text-xs leading-5 outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/20"
        />
        <span className="text-xs leading-relaxed text-chrome">
          Supports standard <code className="font-mono">stdio</code> (<code className="font-mono">command</code> +{" "}
          <code className="font-mono">args</code>) and Streamable HTTP (<code className="font-mono">url</code>) entries.
          Legacy SSE servers are not supported.
        </span>
      </label>
      <div className="flex items-center gap-2">
        {failed && <span role="alert" className="min-w-0 text-xs text-destructive">{failed}</span>}
        <span className="flex-1" />
        <Button variant="ghost" size="xs" disabled={saving} onClick={onCancel}>Cancel</Button>
        <Button size="xs" disabled={!ready} onClick={() => void submit()}>
          {saving ? "Importing…" : "Import"}
        </Button>
      </div>
    </div>
  );
}

let nextKvId = 1;

function toKvRows(entries: readonly McpKeyValueEntryDto[] | undefined): KvRowState[] {
  if (!entries || entries.length === 0) return [];
  return entries.map((entry) => ({
    id: nextKvId++,
    key: entry.key,
    value: entry.value,
    sensitive: entry.sensitive,
    keepExisting: entry.sensitive && entry.configured && entry.value === ""
  }));
}

function toKvPatch(rows: readonly KvRowState[]): McpKeyValuePatchEntry[] {
  const out: McpKeyValuePatchEntry[] = [];
  for (const row of rows) {
    const key = row.key.trim();
    if (!key) continue;
    if (row.keepExisting && row.value === "") {
      out.push({ key, keepExisting: true });
    } else {
      out.push({ key, value: row.value });
    }
  }
  return out;
}

interface ArgRowState {
  id: number;
  value: string;
}

function toArgRows(args: readonly string[] | undefined): ArgRowState[] {
  if (!args || args.length === 0) return [];
  return args.map((value) => ({ id: nextKvId++, value }));
}

function McpServerForm({
  initial,
  onCancel,
  onSubmit
}: {
  initial: McpServerDto | null;
  onCancel: () => void;
  onSubmit: (payload: McpServerFormPayload, name: string) => Promise<void>;
}) {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const initialOAuth = initial?.auth.type === "oauth" ? initial.auth : null;
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [transport, setTransport] = useState<McpTransport>(initial?.transport ?? "stdio");
  const [command, setCommand] = useState(initial?.command ?? "");
  const [argRows, setArgRows] = useState<ArgRowState[]>(() => toArgRows(initial?.args));
  const [cwd, setCwd] = useState(initial?.cwd ?? "");
  const [envRows, setEnvRows] = useState<KvRowState[]>(() => toKvRows(initial?.env));
  const [url, setUrl] = useState(initial?.url ?? "");
  const [authMode, setAuthMode] = useState<"headers" | "oauth">(initialOAuth ? "oauth" : "headers");
  const [oauthClientId, setOAuthClientId] = useState(initialOAuth?.oauthClientId ?? "");
  const [oauthClientSecret, setOAuthClientSecret] = useState(initial?.oauth?.clientSecretRef ?? "");
  const [keepExistingClientSecret, setKeepExistingClientSecret] = useState(
    Boolean(initial?.oauth?.clientSecretConfigured && !initial?.oauth?.clientSecretRef)
  );
  const [oauthScopesStr, setOAuthScopesStr] = useState(initialOAuth?.scopes?.join(" ") ?? "");
  const [oauthCallbackPortStr, setOAuthCallbackPortStr] = useState(
    initialOAuth?.callbackPort !== undefined ? String(initialOAuth.callbackPort) : ""
  );
  const [headerRows, setHeaderRows] = useState<KvRowState[]>(() => toKvRows(initial?.headers));
  const [proxy, setProxy] = useState(initial?.proxy ?? "");
  const [scopes, setScopes] = useState<McpScope[]>(() =>
    initial ? [...initial.scopes] : [...DEFAULT_MCP_SCOPES]
  );
  const [timeoutStr, setTimeoutStr] = useState(String(initial?.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS));
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  const toggleScope = (scope: McpScope) => {
    setScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]
    );
  };

  const trimmedName = name.trim();
  const hasEndpoint =
    transport === "stdio" ? command.trim().length > 0 : url.trim().length > 0;
  const ready = trimmedName.length > 0 && hasEndpoint && scopes.length > 0 && !saving;

  const save = async () => {
    if (!ready) return;
    setSaving(true);
    setFailed(null);
    const parsedTimeout = Number(timeoutStr.trim());
    const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? Math.round(parsedTimeout) : DEFAULT_MCP_TIMEOUT_MS;
    const args = argRows.map((row) => row.value);

    let httpAuth: McpAuthPatchConfig | undefined;
    if (transport === "http") {
      if (authMode === "oauth") {
        let callbackPort: number | undefined;
        if (oauthCallbackPortStr.trim()) {
          const parsedPort = Number(oauthCallbackPortStr.trim());
          if (!Number.isInteger(parsedPort) || parsedPort < MIN_MCP_CALLBACK_PORT || parsedPort > MAX_MCP_CALLBACK_PORT) {
            setFailed(`Callback port must be an integer between ${MIN_MCP_CALLBACK_PORT} and ${MAX_MCP_CALLBACK_PORT}.`);
            setSaving(false);
            return;
          }
          callbackPort = parsedPort;
        }
        const oauthScopes = oauthScopesStr
          .split(/[\s,]+/)
          .map((item) => item.trim())
          .filter(Boolean);
        httpAuth = {
          type: "oauth",
          ...(oauthClientId.trim()
            ? { oauthClientId: oauthClientId.trim() }
            : initial
              ? { oauthClientId: "" }
              : {}),
          ...(keepExistingClientSecret && oauthClientSecret === ""
            ? { keepExistingClientSecret: true }
            : oauthClientSecret
              ? { clientSecret: oauthClientSecret }
              : {}),
          ...(oauthScopes.length > 0 ? { scopes: oauthScopes } : {}),
          ...(callbackPort !== undefined ? { callbackPort } : {})
        };
      } else {
        httpAuth = toKvPatch(headerRows).length > 0 ? { type: "headers" } : { type: "none" };
      }
    }

    const payload: McpServerFormPayload = {
      name: trimmedName,
      description: description.trim(),
      transport,
      ...(transport === "stdio"
        ? {
            command: command.trim(),
            args,
            cwd: cwd.trim(),
            env: toKvPatch(envRows)
          }
        : {
            url: url.trim(),
            headers: toKvPatch(headerRows),
            proxy: proxy.trim(),
            auth: httpAuth
          }),
      scopes,
      timeoutMs
    };

    try {
      await onSubmit(payload, trimmedName);
    } catch (err) {
      const msg = errorText(err);
      if (mountedRef.current) {
        setFailed(msg);
        setSaving(false);
      } else {
        toast.error(msg);
      }
    }
  };

  return (
    <div data-slot="mcp-form" className={cn("flex flex-col gap-3", !initial && "px-3.5 py-3")}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <TextField
          label="Name"
          mono
          value={name}
          placeholder="github"
          onChange={setName}
        />
        <TextField
          label="Description (optional)"
          value={description}
          placeholder="Short hint shown to agents in list_servers"
          onChange={setDescription}
        />
      </div>

      <div className="flex flex-col gap-1">
        <span className="label-micro text-chrome">Transport</span>
        <div className="inline-flex w-fit rounded-md border border-border-soft bg-background p-0.5">
          {(["stdio", "http"] as const).map((kind) => (
            <button
              key={kind}
              type="button"
              data-slot={`mcp-transport-${kind}`}
              onClick={() => setTransport(kind)}
              className={cn(
                "rounded px-3 py-1 text-xs font-medium transition-colors",
                transport === kind
                  ? "bg-panel text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              {kind === "stdio" ? "stdio (Local command)" : "Streamable HTTP"}
            </button>
          ))}
        </div>
      </div>

      {transport === "stdio" ? (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <TextField
              label="Command"
              mono
              value={command}
              placeholder="npx"
              onChange={setCommand}
            />
            <TextField
              label="Working directory (optional)"
              mono
              value={cwd}
              placeholder="/path/to/workspace"
              onChange={setCwd}
            />
          </div>
          <ArgListEditor rows={argRows} onChange={setArgRows} />
          <KeyValueEditor
            label="Environment variables"
            keyPlaceholder="GITHUB_TOKEN"
            valuePlaceholder="{{secret:github_token}}"
            rows={envRows}
            onChange={setEnvRows}
          />
        </>
      ) : (
        <>
          <TextField
            label="Endpoint URL"
            mono
            value={url}
            placeholder="https://mcp.example.com/mcp"
            hint="Streamable HTTP endpoint. Legacy SSE servers are not supported; wrap them with npx -y mcp-remote <url> over stdio instead."
            onChange={setUrl}
          />
          <div className="flex flex-col gap-1">
            <span className="label-micro text-chrome">Authentication</span>
            <div className="inline-flex w-fit rounded-md border border-border-soft bg-background p-0.5">
              {(["headers", "oauth"] as const).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  data-slot={`mcp-auth-${kind}`}
                  onClick={() => setAuthMode(kind)}
                  className={cn(
                    "rounded px-3 py-1 text-xs font-medium transition-colors",
                    authMode === kind
                      ? "bg-panel text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  {kind === "headers" ? "Headers / None" : "OAuth 2.1"}
                </button>
              ))}
            </div>
          </div>
          {authMode === "oauth" && (
            <div data-slot="mcp-oauth-config" className="flex flex-col gap-2.5 rounded-lg border border-border-soft bg-background/60 p-3">
              <p className="text-2xs leading-relaxed text-chrome">
                After saving, click <strong>Sign in</strong> on this server to authorize in your browser. Leave Client ID
                blank to use Dynamic Client Registration (supported by most remote MCP servers).
              </p>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <TextField
                  label="Client ID (optional)"
                  mono
                  value={oauthClientId}
                  placeholder="Leave blank for Dynamic Registration"
                  onChange={setOAuthClientId}
                />
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="label-micro text-chrome">Client Secret (optional)</span>
                    {keepExistingClientSecret && oauthClientSecret === "" && (
                      <button
                        type="button"
                        onClick={() => setKeepExistingClientSecret(false)}
                        className="text-2xs text-chrome hover:text-foreground hover:underline"
                      >
                        Clear stored secret
                      </button>
                    )}
                  </div>
                  <input
                    type={oauthClientSecret && !oauthClientSecret.includes("{{secret:") ? "password" : "text"}
                    value={oauthClientSecret}
                    aria-label="OAuth Client Secret"
                    placeholder={
                      keepExistingClientSecret && oauthClientSecret === ""
                        ? "Configured (leave blank to keep)"
                        : "{{secret:mcp_client_secret}}"
                    }
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(e) => {
                      setOAuthClientSecret(e.target.value);
                      setKeepExistingClientSecret(false);
                    }}
                    className="h-8 rounded-md border border-border bg-background px-2.5 font-mono text-xs outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/20"
                  />
                </div>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_10rem]">
                <TextField
                  label="OAuth scopes (optional)"
                  mono
                  value={oauthScopesStr}
                  placeholder="read write (leave blank for server defaults)"
                  onChange={setOAuthScopesStr}
                />
                <TextField
                  label="Callback port (optional)"
                  mono
                  value={oauthCallbackPortStr}
                  placeholder="Auto"
                  onChange={setOAuthCallbackPortStr}
                />
              </div>
            </div>
          )}
          <KeyValueEditor
            label={authMode === "oauth" ? "Extra HTTP headers (optional)" : "HTTP headers"}
            keyPlaceholder={authMode === "oauth" ? "X-Workspace-Id" : "Authorization"}
            valuePlaceholder={authMode === "oauth" ? "workspace-value" : "Bearer {{secret:api_token}}"}
            rows={headerRows}
            onChange={setHeaderRows}
          />
          <TextField
            label="Proxy (optional)"
            mono
            value={proxy}
            placeholder="http://127.0.0.1:7890 or direct"
            onChange={setProxy}
          />
        </>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_10rem]">
        <div className="flex flex-col gap-1.5">
          <span className="label-micro text-chrome">Available to scopes</span>
          <div className="flex flex-wrap items-center gap-1.5">
            {MCP_SCOPES.map((scope) => {
              const active = scopes.includes(scope);
              return (
                <button
                  key={scope}
                  type="button"
                  data-slot={`mcp-scope-${scope}`}
                  aria-pressed={active}
                  onClick={() => toggleScope(scope)}
                  className={cn(
                    "rounded-md border px-2.5 py-1 text-xs font-medium transition-colors",
                    active
                      ? "border-ring/50 bg-sel text-foreground"
                      : "border-border-soft bg-background text-muted-foreground hover:text-foreground"
                  )}
                >
                  {SCOPE_LABELS[scope]}
                </button>
              );
            })}
          </div>
          {scopes.length === 0 && (
            <span className="text-2xs text-destructive">Select at least one scope.</span>
          )}
        </div>

        <TextField
          label="Timeout (ms)"
          mono
          value={timeoutStr}
          placeholder={String(DEFAULT_MCP_TIMEOUT_MS)}
          onChange={setTimeoutStr}
        />
      </div>

      <div className="flex items-center gap-2 pt-1">
        {failed && <span role="alert" className="min-w-0 text-xs text-destructive">{failed}</span>}
        <span className="flex-1" />
        <Button variant="ghost" size="xs" disabled={saving} onClick={onCancel}>Cancel</Button>
        <Button size="xs" disabled={!ready} onClick={() => void save()} className={cn(saving && "opacity-60")}>
          {saving ? "Saving…" : initial ? "Save changes" : "Add server"}
        </Button>
      </div>
    </div>
  );
}

function ArgListEditor({
  rows,
  onChange
}: {
  rows: ArgRowState[];
  onChange: (next: ArgRowState[]) => void;
}) {
  const addRow = () => onChange([...rows, { id: nextKvId++, value: "" }]);
  const updateRow = (id: number, value: string) =>
    onChange(rows.map((r) => (r.id === id ? { ...r, value } : r)));
  const removeRow = (id: number) => onChange(rows.filter((r) => r.id !== id));

  return (
    <div data-slot="mcp-args-editor" className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between">
        <span className="label-micro text-chrome">Arguments</span>
        <Button type="button" variant="ghost" size="xs" onClick={addRow}>
          <Plus className="size-3" aria-hidden />
          Add argument
        </Button>
      </div>
      {rows.length > 0 && (
        <div className="flex flex-col gap-1.5">
          {rows.map((row, idx) => (
            <div key={row.id} className="flex items-start gap-1.5">
              {row.value.includes("\n") ? (
                <textarea
                  rows={2}
                  value={row.value}
                  aria-label={`Argument ${idx + 1}`}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => updateRow(row.id, e.target.value)}
                  className="min-w-0 flex-1 rounded-md border border-field-border bg-field-bg px-2.5 py-1.5 font-mono text-xs leading-5 outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/20"
                />
              ) : (
                <input
                  type="text"
                  value={row.value}
                  placeholder={idx === 0 ? "-y" : "@modelcontextprotocol/server-filesystem"}
                  aria-label={`Argument ${idx + 1}`}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => updateRow(row.id, e.target.value)}
                  className="h-8 min-w-0 flex-1 rounded-md border border-field-border bg-field-bg px-2.5 font-mono text-xs outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/20 pointer-coarse:h-9"
                />
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Remove argument ${idx + 1}`}
                onClick={() => removeRow(row.id)}
                className="mt-1 text-faint hover:text-destructive"
              >
                <X className="size-3.5" aria-hidden />
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function KeyValueEditor({
  label,
  keyPlaceholder,
  valuePlaceholder,
  rows,
  onChange
}: {
  label: string;
  keyPlaceholder: string;
  valuePlaceholder: string;
  rows: KvRowState[];
  onChange: (next: KvRowState[]) => void;
}) {
  const addRow = () => {
    onChange([...rows, { id: nextKvId++, key: "", value: "", sensitive: false, keepExisting: false }]);
  };

  const updateRow = (id: number, patch: Partial<KvRowState>) => {
    onChange(rows.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  const removeRow = (id: number) => {
    onChange(rows.filter((r) => r.id !== id));
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between">
        <span className="label-micro text-chrome">{label}</span>
        <Button type="button" variant="ghost" size="xs" onClick={addRow}>
          <Plus className="size-3" aria-hidden />
          Add row
        </Button>
      </div>
      {rows.length > 0 && (
        <div className="flex flex-col gap-1.5">
          {rows.map((row) => (
            <div key={row.id} className="flex items-center gap-1.5">
              <input
                type="text"
                value={row.key}
                placeholder={keyPlaceholder}
                aria-label={`${label} key`}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => updateRow(row.id, { key: e.target.value, keepExisting: false })}
                className="h-8 w-40 shrink-0 rounded-md border border-field-border bg-field-bg px-2.5 font-mono text-xs outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/20 pointer-coarse:h-9 sm:w-48"
              />
              <input
                type={row.sensitive && !row.value.includes("{{secret:") ? "password" : "text"}
                value={row.value}
                placeholder={row.keepExisting ? "Saved (leave blank to keep)" : valuePlaceholder}
                aria-label={`${label} value`}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) =>
                  updateRow(row.id, {
                    value: e.target.value,
                    keepExisting: row.keepExisting && e.target.value === ""
                  })
                }
                className="h-8 min-w-0 flex-1 rounded-md border border-field-border bg-field-bg px-2.5 font-mono text-xs outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/20 pointer-coarse:h-9"
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Remove row"
                onClick={() => removeRow(row.id)}
                className="text-faint hover:text-destructive"
              >
                <X className="size-3.5" aria-hidden />
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function McpSkeleton() {
  return (
    <div className="flex flex-col gap-3">
      <Skeleton className="h-3 w-full max-w-lg" />
      <div className="overflow-hidden rounded-lg border border-border-soft bg-panel">
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="flex items-center gap-3 border-t border-border-soft px-4 py-3 first:border-t-0">
            <Skeleton className="h-3 w-32" />
            <Skeleton className="h-3 w-64" />
          </div>
        ))}
      </div>
    </div>
  );
}
