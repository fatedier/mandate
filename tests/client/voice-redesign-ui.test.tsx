import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { useVoiceStore } from "@/store/voice";
import { useVoiceSession } from "@/hooks/useVoiceSession";
import { VoiceControlBar } from "@/routes/voice/VoiceControlBar";
import { VoiceDock } from "@/routes/voice/VoiceDock";
import { VoiceCallSummaryCard } from "@/routes/window/chat/VoiceCallSummaryCard";
import { VOICE_CLIENT_MESSAGES, VOICE_SERVER_MESSAGES } from "@shared/api-contracts";
import { fakeVoiceMedia } from "../helpers/voice-media.js";
import { runCleanups } from "../helpers/cleanup.js";
import { mount } from "../helpers/mount.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";

afterEach(() => {
  runCleanups();
  useVoiceStore.getState().stopVoice();
  useVoiceStore.setState({ stopNotice: null });
});

function Session() {
  useVoiceSession();
  return null;
}

const flush = async () => {
  for (let i = 0; i < 15; i += 1) await Promise.resolve();
};

test("useVoiceSession sends mute & explicit stop frames and tracks call entries, assistantState, and outputActive", async () => {
  const media = fakeVoiceMedia();
  mount(<Session />);
  act(() => useVoiceStore.getState().startVoice());
  await act(flush);

  const ws = media.sockets.at(-1)!;
  ws.readyState = 1;
  media.deliver(ws, { type: VOICE_SERVER_MESSAGES.ready, callId: "vcall_1", model: "gpt-live-1" });
  expect(useVoiceStore.getState().callId).toBe("vcall_1");
  expect(useVoiceStore.getState().activeModel).toBe("gpt-live-1");
  expect(useVoiceStore.getState().connectionState).toBe("listening");

  // Mute sends WS mute frame
  act(() => useVoiceStore.getState().toggleMicMuted());
  await act(flush);
  expect(ws.sent.some((raw) => {
    const m = JSON.parse(raw);
    return m.type === VOICE_CLIENT_MESSAGES.mute && m.muted === true;
  })).toBe(true);

  // Server output-active, assistant-state, call-entry
  media.deliver(ws, { type: VOICE_SERVER_MESSAGES.outputActive, speaking: true });
  media.deliver(ws, { type: VOICE_SERVER_MESSAGES.assistantState, state: "checking" });
  media.deliver(ws, {
    type: VOICE_SERVER_MESSAGES.callEntry,
    entry: {
      id: 1,
      callId: "vcall_1",
      seq: 1,
      kind: "handoff",
      text: "Run backend tests",
      meta: { handoffId: "vho_1" },
      createdAt: "2026-11-28T12:00:00Z"
    }
  });
  expect(useVoiceStore.getState().assistantState).toBe("checking");
  expect(useVoiceStore.getState().callEntries).toHaveLength(1);

  // Explicit user stop sends { type: "stop" } before closing
  act(() => useVoiceStore.getState().stopVoice());
  await act(flush);
  expect(ws.sent.some((raw) => JSON.parse(raw).type === VOICE_CLIENT_MESSAGES.stop)).toBe(true);
});

test("VoiceControlBar renders Mute/Unmute, Transcript toggle, Checking…/Muted state, and LiveCallPanel", () => {
  act(() => {
    useVoiceStore.getState().startVoice();
    useVoiceStore.setState({
      connectionState: "listening",
      assistantState: "checking",
      callEntries: [
        { id: 1, callId: "vcall_1", seq: 1, kind: "user", text: "What is waiting?", meta: null, createdAt: "2026-11-28T12:00:00Z" },
        { id: 2, callId: "vcall_1", seq: 2, kind: "handoff", text: "Add a task", meta: null, createdAt: "2026-11-28T12:00:02Z" }
      ]
    });
  });

  const { host } = mount(<VoiceControlBar />);
  expect(host.textContent).toContain("Checking…");
  // Single mute toggle lives on VoiceMicVisualizer (no duplicate text Mute button).
  expect(host.querySelectorAll('[aria-label="Mute microphone"]')).toHaveLength(1);

  // Toggle live transcript panel
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="Show live transcript"]')!.click());
  expect(host.textContent).toContain("Live call");
  expect(host.textContent).toContain("What is waiting?");
  expect(host.textContent).toContain("Sent to personal agent");
  expect(host.querySelector(".bg-user-bubble") !== null).toBe(true);
  expect(host.querySelector(".text-status-review") !== null).toBe(true);

  // Mute reflects Muted label on both bar and VoiceDock (single mute control on dock too)
  act(() => {
    useVoiceStore.setState({ assistantState: "idle" });
    host.querySelector<HTMLButtonElement>('[aria-label="Mute microphone"]')!.click();
  });
  expect(host.textContent).toContain("Muted");

  const dock = mount(<MemoryRouter initialEntries={["/home"]}><VoiceDock collapsed={false} /></MemoryRouter>);
  expect(dock.host.textContent).toContain("Muted");
  expect(dock.host.querySelectorAll('[aria-label="Unmute microphone"]')).toHaveLength(1);
});

test("VoiceCallSummaryCard shows duration, handoff count, and opens transcript viewer via GET /api/voice/calls/:id", async () => {
  mockFetch(async (call) => {
    if (call.url.includes("/api/voice/calls/vcall_9")) {
      return jsonResponse({
        call: {
          id: "vcall_9",
          activationId: "act_9",
          personalThreadId: "thr_p",
          protocol: "live",
          model: "gpt-live-1",
          voice: "marin",
          status: "ended",
          endReason: "user-stop",
          startedAt: "2026-11-28T12:00:00Z",
          endedAt: "2026-11-28T12:03:12Z",
          durationMs: 192_000,
          usageSeconds: 190,
          summary: "- Checked open tasks",
          transcriptFile: "/tmp/call.md",
          summaryMessageId: "msg_9"
        },
        entries: [
          { id: 1, callId: "vcall_9", seq: 1, kind: "user", text: "Check open tasks", meta: null, createdAt: "2026-11-28T12:00:05Z" },
          { id: 2, callId: "vcall_9", seq: 2, kind: "assistant", text: "Two tasks are open.", meta: null, createdAt: "2026-11-28T12:00:08Z" }
        ]
      });
    }
    return jsonResponse({ error: "not found" }, 404);
  });

  const { host } = mount(
    <VoiceCallSummaryCard
      part={{
        callId: "vcall_9",
        durationMs: 192_000,
        transcriptFile: "/tmp/call.md",
        handoffCount: 1,
        protocol: "live",
        model: "gpt-live-1",
        summary: "- Checked open tasks"
      }}
    />
  );

  expect(host.textContent).toContain("Voice call");
  expect(host.textContent).toContain("3m 12s");
  expect(host.textContent).toContain("1 handoff");

  const viewBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("View transcript"))!;
  expect(viewBtn).toBeDefined();
  act(() => viewBtn.click());
  await act(flush);

  expect(document.body.textContent).toContain("Voice call transcript");
  expect(document.body.textContent).toContain("Check open tasks");
  expect(document.body.textContent).toContain("Two tasks are open.");
});

test("setCallMeta clears stale entries when switching to a new callId, and mergeCallEntries backfills missed entries on same-call reconnect", () => {
  const s = useVoiceStore.getState();
  s.startVoice();
  s.setCallMeta({ callId: "vcall_A", model: "gpt-live-1" });
  s.appendCallEntry({ id: 1, callId: "vcall_A", seq: 1, kind: "user", text: "Call A utterance", meta: null, createdAt: "2026-11-28T12:00:00Z" });
  expect(useVoiceStore.getState().callEntries).toHaveLength(1);

  // Same call reconnect backfill merges missed seq 2 in order without duplicating seq 1
  useVoiceStore.getState().mergeCallEntries("vcall_A", [
    { id: 1, callId: "vcall_A", seq: 1, kind: "user", text: "Call A utterance", meta: null, createdAt: "2026-11-28T12:00:00Z" },
    { id: 2, callId: "vcall_A", seq: 2, kind: "update", text: "Personal agent finished.", meta: null, createdAt: "2026-11-28T12:00:05Z" }
  ]);
  expect(useVoiceStore.getState().callEntries.map((e) => e.seq)).toEqual([1, 2]);

  // Device takeover / Resume here starts a new callId -> old call A entries cleared
  useVoiceStore.getState().setCallMeta({ callId: "vcall_B", model: "gpt-live-1" });
  expect(useVoiceStore.getState().callId).toBe("vcall_B");
  expect(useVoiceStore.getState().callEntries).toEqual([]);
});

test("recoverable turn error keeps connectionState listening and clears on next outputActive", async () => {
  const media = fakeVoiceMedia();
  mount(<Session />);
  const { host } = mount(<VoiceControlBar />);
  act(() => useVoiceStore.getState().startVoice());
  await act(flush);

  const ws = media.sockets.at(-1)!;
  ws.readyState = 1;
  act(() => {
    media.deliver(ws, { type: VOICE_SERVER_MESSAGES.ready, callId: "vcall_rec", model: "gpt-live-1" });
  });
  await act(flush);
  expect(useVoiceStore.getState().connectionState).toBe("listening");

  // Recoverable turn error displays message without forcing terminal error connectionState
  act(() => {
    media.deliver(ws, { type: VOICE_SERVER_MESSAGES.error, message: "Rate limit exceeded", recoverable: true });
  });
  await act(flush);
  expect(useVoiceStore.getState().connectionState).toBe("listening");
  expect(host.textContent).toContain("Last voice turn failed");
  expect(host.textContent).toContain("Rate limit exceeded");

  // Next active output clears the recoverable error notice and enters speaking
  act(() => {
    media.deliver(ws, { type: VOICE_SERVER_MESSAGES.outputActive, speaking: true });
  });
  await act(flush);
  expect(useVoiceStore.getState().errorMessage).toBeNull();
  expect(useVoiceStore.getState().connectionState).toBe("speaking");
});

test("VoiceCallTranscriptViewer offers Retry when fetching the call transcript fails", async () => {
  let attempts = 0;
  mockFetch(async (call) => {
    if (call.url.includes("/api/voice/calls/vcall_retry")) {
      attempts += 1;
      if (attempts === 1) return new Response("boom", { status: 500 });
      return jsonResponse({
        call: {
          id: "vcall_retry",
          activationId: "act_r",
          personalThreadId: "thr_p",
          protocol: "live",
          model: "gpt-live-1",
          voice: "marin",
          status: "ended",
          endReason: "user-stop",
          startedAt: "2026-11-28T12:00:00Z",
          endedAt: "2026-11-28T12:01:00Z",
          durationMs: 60_000,
          usageSeconds: 60,
          summary: "- Recovered",
          transcriptFile: "/tmp/call.md",
          summaryMessageId: "msg_r"
        },
        entries: [
          { id: 1, callId: "vcall_retry", seq: 1, kind: "user", text: "Hello after retry", meta: null, createdAt: "2026-11-28T12:00:05Z" }
        ]
      });
    }
    return jsonResponse({});
  });

  const { host } = mount(
    <VoiceCallSummaryCard
      part={{
        callId: "vcall_retry",
        durationMs: 60_000,
        transcriptFile: "/tmp/call.md",
        handoffCount: 0,
        protocol: "live",
        model: "gpt-live-1",
        summary: "- Recovered"
      }}
    />
  );
  const viewBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("View transcript"))!;
  act(() => viewBtn.click());
  await act(flush);
  expect(document.body.textContent).toContain("Couldn't load transcript.");
  const retryBtn = [...document.body.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Retry")!;
  expect(retryBtn !== undefined).toBe(true);
  act(() => retryBtn.click());
  await act(flush);
  expect(attempts).toBe(2);
  expect(document.body.textContent).toContain("Hello after retry");
});
