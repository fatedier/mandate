import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { useVoiceStore } from "@/store/voice";
import { useVoiceSession } from "@/hooks/useVoiceSession";
import { VoiceControlBar } from "@/routes/voice/VoiceControlBar";
import { VoiceDock } from "@/routes/voice/VoiceDock";
import { MobileVoiceStrip } from "@/routes/voice/MobileVoiceStrip";
import { VoiceCallSummaryCard } from "@/routes/window/chat/VoiceCallSummaryCard";
import { VOICE_SERVER_MESSAGES } from "@shared/api-contracts";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";
import { fakeVoiceMedia } from "../helpers/voice-media.js";
import { usePersonalAgentStore } from "@/store/personal-agent";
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
  const dialog = document.body.querySelector('[data-slot="dialog-content"]');
  expect(dialog !== null).toBe(true);
  expect(document.body.querySelector('[data-slot="sheet-content"]') === null).toBe(true);
  expect(dialog?.textContent).toContain("1m 0s · gpt-live-1");
  expect(dialog?.querySelector('time[dateTime="2026-11-28T12:00:00Z"]') !== null).toBe(true);
});

test("VoiceControlBar, LiveCallPanel, VoiceDock, and MobileVoiceStrip stream real-time delegation activity and deduplicate matching tool entries", async () => {
  const media = fakeVoiceMedia();
  try {
    act(() => {
      usePersonalAgentStore.getState().setAgent({
        threadId: "thr_p",
        name: "Nova",
        named: true,
        unread: false,
        voiceConfigured: true,
        lastVisibleSeq: 0,
        seenSeq: 0,
        questions: []
      });
    });

    mount(<Session />);
    const bar = mount(<VoiceControlBar />);
    act(() => useVoiceStore.getState().startVoice());
    await act(flush);

    const ws = media.sockets.at(-1)!;
    ws.readyState = 1;
    const startedAtMs = Date.now() - 12_000;
    act(() => {
      media.deliver(ws, {
        type: VOICE_SERVER_MESSAGES.ready,
        callId: "vcall_live",
        model: "gpt-live-1.1",
        startedAtMs,
        assistantState: "checking",
        liveActivity: {
          delegationId: "del_ui_1",
          mode: "responses",
          model: "gpt-6-luna",
          phase: "web-search",
          label: "Searching the web…",
          detail: "\"codex initialize\"",
          active: true,
          startedAtMs: startedAtMs + 5000,
          steps: [
            {
              id: "thinking:1",
              phase: "thinking",
              label: "Thought through request",
              reasoning: "Verify clientInfo spec first.",
              status: "done",
              startedAtMs: startedAtMs + 5000,
              finishedAtMs: startedAtMs + 6000
            },
            {
              id: "ws:1",
              phase: "web-search",
              label: "Searching the web…",
              detail: "\"codex initialize\"",
              status: "running",
              startedAtMs: startedAtMs + 6000
            }
          ]
        }
      });
    });
    await act(flush);

    // Inline ticker shows active search even while LiveCallPanel is collapsed
    expect(bar.host.querySelector('[data-slot="voice-live-ticker"]')?.textContent).toContain("Searching the web…");
    expect(bar.host.querySelector('[data-slot="voice-live-ticker"]')?.textContent).toContain("\"codex initialize\"");

    // VoiceDock and MobileVoiceStrip also reflect the live step
    const dock = mount(<MemoryRouter initialEntries={["/home"]}><VoiceDock collapsed={false} /></MemoryRouter>);
    expect(dock.host.querySelector('[data-slot="voice-dock-ticker"]')?.textContent).toContain("Searching the web…");

    const restorePhone = fakePhoneWidth();
    try {
      const strip = mount(<MemoryRouter initialEntries={["/home"]}><MobileVoiceStrip /></MemoryRouter>);
      expect(strip.host.querySelector('[data-slot="voice-strip"]')?.textContent).toContain("Searching the web…");
      const stripMute = strip.host.querySelector<HTMLButtonElement>('[aria-label="Mute microphone"]')!;
      expect(stripMute).not.toBeNull();
      act(() => stripMute.click());
      expect(useVoiceStore.getState().micMuted).toBe(true);
      act(() => strip.host.querySelector<HTMLButtonElement>('[aria-label="Unmute microphone"]')!.click());
      expect(useVoiceStore.getState().micMuted).toBe(false);
      strip.unmount();
    } finally {
      restorePhone();
    }

    // Open LiveCallPanel and verify delegation card + deduplication of matching tool callEntry
    act(() => {
      media.deliver(ws, {
        type: VOICE_SERVER_MESSAGES.callEntry,
        entry: {
          id: 10,
          callId: "vcall_live",
          seq: 1,
          kind: "user",
          text: "Check the spec",
          meta: null,
          createdAt: new Date(startedAtMs + 4500).toISOString()
        }
      });
      media.deliver(ws, {
        type: VOICE_SERVER_MESSAGES.callEntry,
        entry: {
          id: 11,
          callId: "vcall_live",
          seq: 2,
          kind: "tool",
          text: "Searched the web",
          meta: { tool: "web_search", ok: true, delegationId: "del_ui_1" },
          createdAt: new Date(startedAtMs + 7000).toISOString()
        }
      });
    });
    act(() => bar.host.querySelector<HTMLButtonElement>('[aria-label="Show live transcript"]')!.click());

    const card = bar.host.querySelector('[data-slot="voice-live-delegation"]');
    expect(card !== null).toBe(true);
    expect(card?.textContent).toContain("Delegating to gpt-6-luna");
    expect(card?.textContent).toContain("responses");
    expect(card?.textContent).toContain("Verify clientInfo spec first.");
    expect(bar.host.querySelectorAll('[data-slot="voice-live-step"]')).toHaveLength(2);
    // Matching persisted tool entry is deduplicated while live delegation card is shown
    expect(bar.host.textContent?.match(/Searched the web/g) ?? []).toHaveLength(0);

    // Completing delegation transitions bar back to Speaking while keeping completed card in panel
    act(() => {
      media.deliver(ws, {
        type: VOICE_SERVER_MESSAGES.liveActivity,
        activity: {
          delegationId: "del_ui_1",
          mode: "responses",
          model: "gpt-6-luna",
          phase: "responding",
          label: "Completed",
          active: false,
          startedAtMs: startedAtMs + 5000,
          finishedAtMs: startedAtMs + 8500,
          steps: [
            {
              id: "thinking:1",
              phase: "thinking",
              label: "Thought through request",
              status: "done",
              startedAtMs: startedAtMs + 5000,
              finishedAtMs: startedAtMs + 6000
            },
            {
              id: "ws:1",
              phase: "web-search",
              label: "Searched the web",
              detail: "\"codex initialize\"",
              status: "done",
              startedAtMs: startedAtMs + 6000,
              finishedAtMs: startedAtMs + 8500
            }
          ]
        }
      });
      media.deliver(ws, { type: VOICE_SERVER_MESSAGES.assistantState, state: "idle" });
      media.deliver(ws, { type: VOICE_SERVER_MESSAGES.outputActive, speaking: true });
    });
    await act(flush);

    expect(bar.host.querySelector('[data-slot="voice-studio-bar"]')?.textContent).toContain("Speaking");
    expect(bar.host.querySelector('[data-slot="voice-live-delegation"]')?.getAttribute("data-active")).toBe("false");
    expect(bar.host.querySelector('[data-slot="voice-live-delegation"]')?.textContent).toContain("Completed 2 steps");

    // Overall failure renders "Delegation failed" even if earlier steps all finished as "done",
    // and persisted tool entries whose activityStepId was pruned stay visible in the transcript.
    act(() => {
      media.deliver(ws, {
        type: VOICE_SERVER_MESSAGES.callEntry,
        entry: {
          id: 12,
          callId: "vcall_live",
          seq: 3,
          kind: "tool",
          text: "Checked waiting items",
          meta: { tool: "waiting_on_you", ok: true, delegationId: "del_ui_fail", activityStepId: "tool:pruned" },
          createdAt: new Date(startedAtMs + 9000).toISOString()
        }
      });
      media.deliver(ws, {
        type: VOICE_SERVER_MESSAGES.liveActivity,
        activity: {
          delegationId: "del_ui_fail",
          mode: "responses",
          model: "gpt-6-luna",
          phase: "responding",
          label: "Failed",
          active: false,
          failed: true,
          startedAtMs: startedAtMs + 9000,
          finishedAtMs: startedAtMs + 10_000,
          steps: [
            {
              id: "thinking:9",
              phase: "thinking",
              label: "Thought through request",
              status: "done",
              startedAtMs: startedAtMs + 9000,
              finishedAtMs: startedAtMs + 9500
            }
          ]
        }
      });
    });
    await act(flush);
    expect(bar.host.querySelector('[data-slot="voice-live-delegation"]')?.textContent).toContain("Delegation failed");
    expect(bar.host.textContent).toContain("Checked waiting items");

    // When a delegation recovers from an earlier failed tool step (failed: false),
    // the card heading reflects the successful final outcome while keeping the failed step visible.
    act(() => {
      media.deliver(ws, {
        type: VOICE_SERVER_MESSAGES.liveActivity,
        activity: {
          delegationId: "del_ui_retry_ok",
          mode: "responses",
          model: "gpt-6-luna",
          phase: "responding",
          label: "Completed",
          active: false,
          failed: false,
          startedAtMs: startedAtMs + 11_000,
          finishedAtMs: startedAtMs + 12_500,
          steps: [
            {
              id: "tool:1",
              phase: "tool",
              label: "Checked threads (failed)",
              status: "error",
              startedAtMs: startedAtMs + 11_000,
              finishedAtMs: startedAtMs + 11_500
            },
            {
              id: "tool:2",
              phase: "tool",
              label: "Checked threads",
              status: "done",
              startedAtMs: startedAtMs + 11_500,
              finishedAtMs: startedAtMs + 12_500
            }
          ]
        }
      });
    });
    await act(flush);
    expect(bar.host.querySelector('[data-slot="voice-live-delegation"]')?.textContent).toContain("Completed 2 steps");
    expect(bar.host.querySelector('[data-slot="voice-live-delegation"]')?.textContent).toContain("Checked threads (failed)");

    // Multi-segment assistant replies (3+ pause-flushed entries) keep the completed card before Answer 1.
    act(() => {
      useVoiceStore.setState({
        callEntries: [
          { id: 20, callId: "vcall_live", seq: 10, kind: "user", text: "Multi-part question", meta: null, createdAt: new Date(startedAtMs + 13_000).toISOString() },
          { id: 21, callId: "vcall_live", seq: 11, kind: "assistant", text: "Answer part one.", meta: null, createdAt: new Date(startedAtMs + 14_000).toISOString() },
          { id: 22, callId: "vcall_live", seq: 12, kind: "assistant", text: "Answer part two.", meta: null, createdAt: new Date(startedAtMs + 15_500).toISOString() },
          { id: 23, callId: "vcall_live", seq: 13, kind: "assistant", text: "Answer part three.", meta: null, createdAt: new Date(startedAtMs + 17_000).toISOString() }
        ],
        liveActivity: {
          delegationId: "del_multi",
          mode: "responses",
          model: "gpt-6-luna",
          phase: "responding",
          label: "Completed",
          active: false,
          failed: false,
          startedAtMs: startedAtMs + 13_200,
          finishedAtMs: startedAtMs + 13_900,
          steps: [
            {
              id: "thinking:20",
              phase: "thinking",
              label: "Thought through request",
              status: "done",
              startedAtMs: startedAtMs + 13_200,
              finishedAtMs: startedAtMs + 13_900
            }
          ]
        }
      });
    });
    const panelText = bar.host.querySelector('[data-slot="live-call-panel"]')?.textContent ?? "";
    expect(panelText.indexOf("Multi-part question")).toBeLessThan(panelText.indexOf("Completed 1 step"));
    expect(panelText.indexOf("Completed 1 step")).toBeLessThan(panelText.indexOf("Answer part one."));
    expect(panelText.indexOf("Answer part one.")).toBeLessThan(panelText.indexOf("Answer part three."));
  } finally {
    media.restore();
    usePersonalAgentStore.setState({ agent: null });
  }
});
