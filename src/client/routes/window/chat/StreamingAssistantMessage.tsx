import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { MarkdownView } from "@/components/MarkdownView";
import { useAgentChatStore } from "@/store/agent-chat";
import type { AgentChatStore } from "@/store/agent-chat-types";

const STREAMING_RENDER_INTERVAL_MS = 80;

interface StreamingAssistantMessageProps {
  threadId: string | null;
  wakeId: string;
  /** Its key as a row of the transcript, when it is one (arriving-rows). */
  rowKey?: string;
  /** Called synchronously in layout after the rendered text changes so a
   *  following transcript pins before paint without re-rendering the list. */
  onGrowth?: () => void;
}

function streamTextFor(state: AgentChatStore, threadId: string | null, wakeId: string): string {
  if (!threadId) return "";
  const entry = state.messageStreams.get(threadId);
  return entry && !entry.hidden && entry.wakeId === wakeId ? entry.totalText : "";
}

/** Subscribes directly to the thread's live stream and throttles React commits
 *  to at most once per `intervalMs` (leading + trailing), so per-token deltas
 *  never re-render `ChatConversation`, `ChatMessageList`, or even this bubble
 *  between throttle windows. */
function useThrottledStreamText(threadId: string | null, wakeId: string, intervalMs: number): string {
  const [text, setText] = useState(() => streamTextFor(useAgentChatStore.getState(), threadId, wakeId));
  const lastUpdateRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const renderedRef = useRef(text);
  const latestRef = useRef(text);

  useEffect(() => {
    let disposed = false;
    const commit = (next: string, at: number) => {
      renderedRef.current = next;
      lastUpdateRef.current = at;
      setText(next);
    };
    const sync = (next: string) => {
      if (disposed) return;
      if (next === latestRef.current && next === renderedRef.current) return;
      latestRef.current = next;
      const now = Date.now();
      const elapsed = now >= lastUpdateRef.current ? now - lastUpdateRef.current : intervalMs;
      if (elapsed >= intervalMs) {
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        commit(next, now);
        return;
      }
      if (timerRef.current === null) {
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          commit(latestRef.current, Date.now());
        }, intervalMs - elapsed);
      }
    };

    const unsubscribe = useAgentChatStore.subscribe((state) => {
      sync(streamTextFor(state, threadId, wakeId));
    });
    const current = streamTextFor(useAgentChatStore.getState(), threadId, wakeId);
    if (current !== renderedRef.current) {
      queueMicrotask(() => {
        if (!disposed) sync(streamTextFor(useAgentChatStore.getState(), threadId, wakeId));
      });
    }
    return () => {
      disposed = true;
      unsubscribe();
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [threadId, wakeId, intervalMs]);

  return text;
}

export const StreamingAssistantMessage = memo(function StreamingAssistantMessage({
  threadId,
  wakeId,
  rowKey,
  onGrowth
}: StreamingAssistantMessageProps) {
  const text = useThrottledStreamText(threadId, wakeId, STREAMING_RENDER_INTERVAL_MS);
  useLayoutEffect(() => {
    onGrowth?.();
  }, [text, onGrowth]);

  return (
    <div data-slot="streaming-reply" data-row-key={rowKey} className="flex flex-col gap-1">
      <div className="relative">
        <MarkdownView text={text || " "} streaming chatProse />
        <span className="inline-block w-1 h-3 bg-foreground/70 ml-0.5 align-middle animate-pulse" aria-hidden="true" />
      </div>
    </div>
  );
});
