import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { Hono } from "hono";
import { VoiceCallStore } from "../src/server/modules/voice/voice-call-store.js";
import { writeVoiceCallArchive } from "../src/server/modules/voice/voice-transcript-archive.js";
import { mountVoiceCallRoutes } from "../src/server/modules/voice/voice-routes.js";
import { tempDir } from "./helpers/temp.js";

describe("VoiceCallStore, transcript archive, and GET /api/voice/calls/:id", () => {
  test("creates tables idempotently, appends monotonic entries, records usage/finalize, and returns recent dialogue turns", () => {
    const db = new Database(":memory:");
    const store = new VoiceCallStore(db);
    // Idempotent second bootstrap
    new VoiceCallStore(db);

    const call = store.createCall({
      activationId: "act-1",
      personalThreadId: "thr_personal",
      model: "gpt-live-1",
      voice: "marin"
    });
    expect(call.id.startsWith("vcall_")).toBe(true);
    expect(call.status).toBe("active");

    const e1 = store.appendEntry(call.id, { kind: "user", text: "What is waiting on me?" });
    const e2 = store.appendEntry(call.id, { kind: "tool", text: "Checked waiting items", meta: { tool: "waiting_on_you" } });
    const e3 = store.appendEntry(call.id, { kind: "assistant", text: "Nothing is waiting right now." });
    const e4 = store.appendEntry(call.id, { kind: "handoff", text: "Ask backend thread to run tests", meta: { handoffId: "vh_1" } });
    expect([e1.seq, e2.seq, e3.seq, e4.seq]).toEqual([1, 2, 3, 4]);
    expect(store.countEntriesByKind(call.id, "user")).toBe(1);
    expect(store.countEntriesByKind(call.id, "handoff")).toBe(1);

    expect(store.recentDialogueTurns(call.id, 8)).toEqual([
      { role: "user", text: "What is waiting on me?" },
      { role: "assistant", text: "Nothing is waiting right now." }
    ]);

    store.updateUsage(call.id, { usageSeconds: 42.5, durationMs: 43000 });
    store.finalizeCall(call.id, {
      status: "ended",
      endReason: "user-stop",
      durationMs: 45000,
      usageSeconds: 44.2,
      summary: "- Checked waiting items\n- Handed off test run",
      transcriptFile: "/tmp/voice-calls/test.md",
      summaryMessageId: "msg_1"
    });

    const detail = store.getCall(call.id);
    expect(detail).not.toBeNull();
    expect(detail!.call.protocol).toBe("live");
    expect(detail!.call.model).toBe("gpt-live-1");
    expect(detail!.call.status).toBe("ended");
    expect(detail!.call.usageSeconds).toBe(44.2);
    expect(detail!.call.summary).toContain("Checked waiting items");
    expect(detail!.entries).toHaveLength(4);
    expect(detail!.entries[1]!.meta).toEqual({ tool: "waiting_on_you" });
    expect(store.getCall("vcall_missing")).toBeNull();
  });

  test("writes UTF-8 markdown archive with metadata and entries", () => {
    const db = new Database(":memory:");
    const store = new VoiceCallStore(db);
    const call = store.createCall({
      activationId: "act-2",
      personalThreadId: "thr_personal",
      model: "gpt-live-1",
      voice: "marin"
    });
    store.appendEntry(call.id, { kind: "user", text: "Check open tasks" });
    store.appendEntry(call.id, { kind: "assistant", text: "You have two open tasks." });
    const detail = store.getCall(call.id)!;

    const dir = tempDir("md-voice-archive-");
    const file = writeVoiceCallArchive(dir, detail.call, detail.entries, "UTC");
    expect(path.dirname(file)).toBe(dir);
    expect(fs.existsSync(file)).toBe(true);
    const text = fs.readFileSync(file, "utf8");
    expect(text).toContain(call.id);
    expect(text).toContain("gpt-live-1");
    expect(text).toContain("Check open tasks");
    expect(text).toContain("You have two open tasks.");
  });

  test("GET /api/voice/calls/:id returns call detail or 404", async () => {
    const db = new Database(":memory:");
    const store = new VoiceCallStore(db);
    const call = store.createCall({
      activationId: "act-3",
      personalThreadId: "thr_personal",
      model: "gpt-live-1",
      voice: "marin"
    });
    store.appendEntry(call.id, { kind: "user", text: "Hello" });

    const app = new Hono();
    mountVoiceCallRoutes(app, store);

    const ok = await app.request(`/api/voice/calls/${call.id}`);
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.call.id).toBe(call.id);
    expect(body.entries).toHaveLength(1);

    const missing = await app.request("/api/voice/calls/vcall_nope");
    expect(missing.status).toBe(404);

    // Historical realtime rows in SQLite retain their stored protocol when read back
    db.prepare(`
      INSERT INTO voice_calls (
        id, activation_id, personal_thread_id, protocol, model, voice, status, started_at, duration_ms
      ) VALUES ('vcall_hist_rt', 'act_hist', 'thr_personal', 'realtime', 'gpt-realtime-2', 'marin', 'ended', '2026-11-28T00:00:00Z', 1000)
    `).run();
    const hist = store.getCallHeader("vcall_hist_rt");
    expect(hist?.protocol).toBe("realtime");
    expect(hist?.model).toBe("gpt-realtime-2");
  });
});
