import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import {
  pinChatScope, useAgentChatStore, scopeKey, type ChatThreadScope, type ThreadState
} from "@/store/agent-chat";
import type { AgentMessageAttachment } from "@shared/agent-message-types";
import type { Mention } from "@shared/mentions";
import type { PageQuote } from "@shared/page-quotes";

/** Pins a conversation scope against LRU eviction for the component's mounted
 *  lifetime. When `anchorRef` is supplied, React Activity hides (which run
 *  effect cleanups while keeping DOM nodes connected) preserve the pin until
 *  reveal, scope change, or actual DOM detachment. */
export function usePinChatScope(
  scope: ChatThreadScope | null,
  anchorRef?: RefObject<Element | null>
): void {
  const key = scope ? scopeKey(scope) : null;
  const latestAnchorRef = useRef<Element | null>(null);
  const pinRef = useRef<{ round: number; kept: (() => void) | null }>({ round: 0, kept: null });

  useLayoutEffect(() => {
    if (anchorRef?.current) latestAnchorRef.current = anchorRef.current;
  });

  useLayoutEffect(() => {
    const state = pinRef.current;
    const round = ++state.round;
    const prev = state.kept;
    state.kept = null;
    if (!scope || !key) {
      prev?.();
      return;
    }
    if (anchorRef?.current) latestAnchorRef.current = anchorRef.current;
    const isAlive = anchorRef
      ? () => Boolean((anchorRef.current ?? latestAnchorRef.current)?.isConnected)
      : undefined;
    const release = pinChatScope(scope, isAlive);
    prev?.();
    return () => {
      queueMicrotask(() => {
        if (state.round === round && isAlive?.()) {
          state.kept = release;
        } else {
          if (state.kept === release) state.kept = null;
          release();
        }
      });
    };
  }, [scope, key, anchorRef]);
}

/** One conversation — main or side — and the actions on it. Loading it is
 *  the caller's: ChatConversation shows the load's failure. */
export function useAgentChat(
  scope: ChatThreadScope | null,
  anchorRef?: RefObject<Element | null>
): {
  thread: ThreadState | null;
  send: (
    content: string,
    attachments?: AgentMessageAttachment[],
    mentions?: Mention[],
    pageQuotes?: PageQuote[]
  ) => Promise<void>;
  retry: (localId: string) => Promise<void>;
  deleteQueued: (localId: string) => Promise<void>;
  loadOlder: (apply?: (write: () => void) => void) => Promise<void>;
} {
  const sendMessage = useAgentChatStore((s) => s.sendMessage);
  const retryFailedMessage = useAgentChatStore((s) => s.retryFailedMessage);
  const deleteQueuedMessage = useAgentChatStore((s) => s.deleteQueuedMessage);
  const loadOlder = useAgentChatStore((s) => s.loadOlder);
  const key = scope ? scopeKey(scope) : null;
  usePinChatScope(scope, anchorRef);
  const thread = useAgentChatStore((s) =>
    key ? s.threadsByScope.get(key) ?? null : null
  );

  const send = useCallback(
    async (
      content: string,
      attachments?: AgentMessageAttachment[],
      mentions?: Mention[],
      pageQuotes?: PageQuote[]
    ) => {
      // Drawer UIs read send status from the pending message entries, so the
      // terminal status sendMessage resolves with is intentionally discarded.
      if (scope) await sendMessage(scope, content, attachments, mentions, pageQuotes);
    },
    [scope, sendMessage]
  );
  const retry = useCallback(
    (localId: string) => scope ? retryFailedMessage(scope, localId) : Promise.resolve(),
    [scope, retryFailedMessage]
  );
  const deleteQueued = useCallback(
    (localId: string) => scope ? deleteQueuedMessage(scope, localId) : Promise.resolve(),
    [scope, deleteQueuedMessage]
  );
  const loadOlderForScope = useCallback(
    (apply?: (write: () => void) => void) => scope ? loadOlder(scope, apply) : Promise.resolve(),
    [scope, loadOlder]
  );

  return {
    thread,
    send,
    retry,
    deleteQueued,
    loadOlder: loadOlderForScope
  };
}
