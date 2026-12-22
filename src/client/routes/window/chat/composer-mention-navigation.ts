import { useMemo } from "react";
import { useLocation, useNavigate } from "react-router";
import type { Mention } from "@shared/mentions";
import { useRouteCovered } from "@/lib/covered-route";
import { getLastNonCanvasPath } from "@/lib/last-non-canvas-path";
import { threadHref } from "@/lib/worker-href";
import { useAgentPageUi } from "@/store/agent-page-ui";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useVoiceStore } from "@/store/voice";
import { useWorkerPanelStore } from "@/store/worker-panel";
import { requestComposerMention, useComposerMentionRequests } from "./composer-mention-request";
import type { ComposerMentionTarget } from "./composer-mention-target";
import type { AgentChatScope } from "@/store/agent-chat";
import { scopeKey } from "@/store/agent-chat-utils";

export interface MentionDestination {
  href: string;
  draftKey: string;
  kind: "personal" | "manager" | "side_chat";
}

/** The conversation a standalone canvas's Mention returns to. A worker's
 *  view is reduced to its manager thread: workers have no @ composer. */
export function mentionDestination(lastPath: string, personalThreadId: string | null): MentionDestination | null {
  const personal: MentionDestination | null = personalThreadId ? { href: "/agent", draftKey: `personal:${personalThreadId}`, kind: "personal" } : null;
  if (!lastPath.startsWith("/") || lastPath.startsWith("/canvas/")) return personal;
  let url: URL;
  try {
    url = new URL(lastPath, "https://mention.invalid");
  } catch {
    return personal;
  }
  if (url.pathname === "/agent") return personal;
  const side = /^\/agent\/side-chats\/([^/]+)$/.exec(url.pathname);
  if (side) {
    const threadId = decodePart(side[1]!);
    if (threadId) return { href: `${url.pathname}${url.search}${url.hash}`, draftKey: `side_chat:${threadId}`, kind: "side_chat" };
  }
  const manager = /^\/threads\/([^/]+)$/.exec(url.pathname);
  if (manager) {
    const threadId = decodePart(manager[1]!);
    if (threadId) return { href: threadHref(threadId), draftKey: `manager:${threadId}`, kind: "manager" };
  }
  return personal;
}

function decodePart(part: string): string | null {
  try {
    return decodeURIComponent(part) || null;
  } catch {
    return null;
  }
}

/** Brings the page's composer back in sight without navigating. */
export function showPersonalMentionComposer(): void {
  const ui = useAgentPageUi.getState();
  ui.setMaximized(false);
  ui.setNarrowView("chat");
}

export function showManagerMentionComposer(): void {
  const panel = useWorkerPanelStore.getState();
  panel.setMaximized(null);
  panel.setNarrowView("chat");
  panel.setSheet("closed");
}

/** A page's target for the panel beside its conversation. It exists only
 *  while ChatConversation itself says its composer is drawn (not voice,
 *  message selection or a read-only thread). */
export function usePageComposerMentionTarget(scope: AgentChatScope, excludeId: string | null): ComposerMentionTarget | null {
  const key = scopeKey(scope);
  const available = useComposerMentionRequests((s) => s.available[key] === true);
  return useMemo<ComposerMentionTarget | null>(() => {
    if (!available) return null;
    return {
      excludeId,
      insert: (mention) => {
        requestComposerMention(key, mention);
        if (scope.type === "personal") showPersonalMentionComposer();
        if (scope.type === "manager") showManagerMentionComposer();
      }
    };
  }, [available, excludeId, key, scope]);
}

/** A canvas page or modal has no page-level composer target. Its Mention
 *  queues the insertion for the conversation being returned to, then goes
 *  there; ChatInput consumes it on arrival. */
export function useStandaloneComposerMentionTarget(enabled: boolean): ComposerMentionTarget | null {
  const location = useLocation();
  const navigate = useNavigate();
  const personalThreadId = usePersonalAgentStore((s) => s.agent?.named ? s.agent.threadId : null);
  const archived = useManagerThreadsStore((s) => s.archived);
  const voiceMode = useVoiceStore((s) => s.voiceMode);
  const sourcePath = location.pathname.startsWith("/canvas/")
    ? getLastNonCanvasPath()
    : `${location.pathname}${location.search}${location.hash}`;
  const destination = useMemo(() => enabled ? mentionDestination(sourcePath, personalThreadId) : null, [enabled, sourcePath, personalThreadId]);
  // KeptPage retains both the conversation and this registration. Selection
  // mode (and every other hidden-composer state) is therefore known here.
  const retainedUnavailable = useComposerMentionRequests((s) => destination ? s.available[destination.draftKey] === false : false);
  return useMemo<ComposerMentionTarget | null>(() => {
    // A panel without a target has no fallback of its own; an archived
    // thread's composer is read-only, and voice owns the personal agent's composer.
    if (!destination || retainedUnavailable || (destination.kind === "manager" && archived.some((t) => `manager:${t.id}` === destination.draftKey)) || (destination.kind === "personal" && voiceMode)) return null;
    return {
      excludeId: destination.kind === "manager" ? destination.draftKey.slice("manager:".length) : null,
      insert: (mention: Mention) => {
        requestComposerMention(destination.draftKey, mention);
        if (destination.kind === "personal") showPersonalMentionComposer();
        if (destination.kind === "manager") showManagerMentionComposer();
        navigate(destination.href);
      }
    };
  }, [destination, retainedUnavailable, navigate, archived, voiceMode]);
}

/** The active page's conversation composer target for navigation chrome (the
 *  sidebar and mobile drawer), which sit outside the route's own provider.
 *  Present only on a conversation page whose composer is drawn and uncovered. */
export function useActiveComposerMentionTarget(onInsert?: (draftKey: string) => void): ComposerMentionTarget | null {
  const { pathname } = useLocation();
  const covered = useRouteCovered();
  const personalThreadId = usePersonalAgentStore((s) => (s.agent?.named ? s.agent.threadId : null));
  const current = useMemo<{ draftKey: string; excludeId: string | null; kind: "personal" | "manager" | "side_chat" } | null>(() => {
    if (covered) return null;
    if (pathname === "/agent") {
      return personalThreadId ? { draftKey: `personal:${personalThreadId}`, excludeId: null, kind: "personal" } : null;
    }
    const side = /^\/agent\/side-chats\/([^/]+)$/.exec(pathname);
    if (side) {
      const threadId = decodePart(side[1]!);
      return threadId ? { draftKey: `side_chat:${threadId}`, excludeId: null, kind: "side_chat" } : null;
    }
    const manager = /^\/threads\/([^/]+)$/.exec(pathname);
    if (manager) {
      const threadId = decodePart(manager[1]!);
      return threadId ? { draftKey: `manager:${threadId}`, excludeId: threadId, kind: "manager" } : null;
    }
    return null;
  }, [covered, pathname, personalThreadId]);
  const available = useComposerMentionRequests((s) => (current ? s.available[current.draftKey] === true : false));
  return useMemo<ComposerMentionTarget | null>(() => {
    if (!current || !available) return null;
    return {
      excludeId: current.excludeId,
      insert: (mention) => {
        requestComposerMention(current.draftKey, mention);
        if (current.kind === "personal") showPersonalMentionComposer();
        if (current.kind === "manager") showManagerMentionComposer();
        onInsert?.(current.draftKey);
      }
    };
  }, [available, current, onInsert]);
}
