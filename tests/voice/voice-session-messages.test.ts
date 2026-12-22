import { describe, expect, test } from "bun:test";
import type { AgentMessage, AgentStore } from "../../src/server/modules/agent/agent-store.js";
import {
  collectVoicePreloadItems,
  DEFAULT_VOICE_PRELOAD_MAX_CHARS,
  DEFAULT_VOICE_PRELOAD_MAX_ITEMS
} from "../../src/server/modules/voice/voice-session-messages.js";

function msg(id: number, role: "user" | "assistant", text: string, source?: string): AgentMessage {
  return {
    id: `m_${id}`,
    threadId: "thr_personal",
    seq: id,
    role,
    source: source ?? (role === "user" ? "user" : "assistant"),
    content: role === "user" ? { type: "text", text } : { type: "assistant", text },
    createdAt: new Date(2026, 11, 19, 10, id).toISOString()
  } as unknown as AgentMessage;
}

function fakeStore(messages: readonly AgentMessage[]): Pick<AgentStore, "forEachNewestFirst"> {
  return {
    forEachNewestFirst(_threadId, visit) {
      for (let i = messages.length - 1; i >= 0; i--) {
        if (visit(messages[i]!) === false) break;
      }
    }
  };
}

describe("collectVoicePreloadItems", () => {
  test("collects newest dialogue within character budget in oldest-first order and skips non-dialogue rows", () => {
    const store = fakeStore([
      msg(1, "user", "a".repeat(60)),
      msg(2, "assistant", "b".repeat(60)),
      msg(3, "user", "ignored runtime snapshot", "runtime_context"),
      msg(4, "user", "c".repeat(40)),
      msg(5, "assistant", "d".repeat(40))
    ]);

    expect(collectVoicePreloadItems(store, "thr_personal", { maxChars: 100 })).toEqual([
      { role: "user", text: "c".repeat(40) },
      { role: "assistant", text: "d".repeat(40) }
    ]);
  });

  test("caps short message bursts at maxItems", () => {
    const all = Array.from({ length: DEFAULT_VOICE_PRELOAD_MAX_ITEMS + 15 }, (_, idx) =>
      msg(idx + 1, idx % 2 === 0 ? "user" : "assistant", `turn-${idx + 1}`)
    );
    const items = collectVoicePreloadItems(fakeStore(all), "thr_personal");
    expect(items).toHaveLength(DEFAULT_VOICE_PRELOAD_MAX_ITEMS);
    expect(items[0]?.text).toBe("turn-16");
    expect(items.at(-1)?.text).toBe(`turn-${DEFAULT_VOICE_PRELOAD_MAX_ITEMS + 15}`);
  });

  test("keeps the tail of a single oversized newest message so concluding instructions survive", () => {
    const store = fakeStore([
      msg(1, "user", "earlier short turn"),
      msg(2, "assistant", `${"x".repeat(DEFAULT_VOICE_PRELOAD_MAX_CHARS + 500)} FINAL_CORRECTION`)
    ]);
    const items = collectVoicePreloadItems(store, "thr_personal");
    expect(items).toHaveLength(1);
    expect(items[0]?.text.length).toBe(DEFAULT_VOICE_PRELOAD_MAX_CHARS);
    expect(items[0]?.text.startsWith("…")).toBe(true);
    expect(items[0]?.text.endsWith("FINAL_CORRECTION")).toBe(true);
  });

  test("returns empty when budget is zero", () => {
    const store = fakeStore([msg(1, "user", "hello")]);
    expect(collectVoicePreloadItems(store, "thr_personal", { maxChars: 0 })).toEqual([]);
    expect(collectVoicePreloadItems(store, "thr_personal", { maxItems: 0 })).toEqual([]);
  });
});
