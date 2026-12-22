import { act } from "react";
import { afterEach, expect, test } from "bun:test";
import { mount, settleUntil } from "../helpers/mount.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";
import { stub } from "../helpers/typed.js";
import type { AgentMessage } from "@/store/agent-chat";
import { causeForTriggerMessage } from "@/routes/window/chat/chatProvenance";
import { ChatProvenanceLine } from "@/routes/window/chat/ChatProvenanceLine";
import { renderPaneMonitorMessage, type PaneTail, type StoredPaneMonitor, type PaneMonitorTriggerReason } from "../../src/server/modules/agent/pane-monitor-manager.js";
import { renderCommandMonitorMessage } from "../../src/server/modules/agent/command-monitor-manager.js";
import { joinPendingWakes, renderScheduleWake } from "../../src/server/modules/schedules/schedule-messages.js";

afterEach(() => { runCleanups(); });

// A cause line opens what is behind it: how it fired, the agent's note
// whole, the pane's last lines or the command's output and errors. Not the
// message the model read: no ids, no words for the model. The events are
// the server's own renderings, so the card reads what the server writes.

const AT = "2026-10-27T07:04:00.000Z";
const message = (source: string, text: string, createdAt = AT, metadata?: Record<string, unknown>): AgentMessage => ({
  id: "m1", seq: 1, threadId: "thr_m", role: "user", source, sourceThreadId: null, wakeId: null,
  wakeReason: null, wakeMetadata: null, wakeStartedAt: null, createdAt,
  content: { type: "text", text, ...(metadata ? { metadata } : {}) }
} as unknown as AgentMessage);

const PANE_NOTE = "The review of the notes. When it settles, read its verdict and send the notes on if nothing blocks.";
const watch = stub<StoredPaneMonitor>({ id: "mon_pane_preview01", windowKey: "md-notes:release-notes", paneId: "%42", paneName: "Review", stableMs: 30_000, note: PANE_NOTE });
const paneEvent = (reason: PaneMonitorTriggerReason = "settled", tail: PaneTail | null = { status: "captured", text: "  def check():\n      return ready\nVerdict: one fix needed." }) =>
  message("pane-monitor", renderPaneMonitorMessage(watch, reason, tail));

type MonitorRow = Parameters<typeof renderCommandMonitorMessage>[0];
const monitorRow: MonitorRow = { id: "mon_preview01", command: "bun scripts/check-links.ts docs/notes.md", every_ms: 120_000, wake_when: "succeeds", note: "Once the links pass, send the notes for a final read.", description: "Link check on the notes" };
const commandEvent = (result: Parameters<typeof renderCommandMonitorMessage>[1], detail: Parameters<typeof renderCommandMonitorMessage>[2], row: Partial<MonitorRow> = {}) =>
  message("command-monitor", renderCommandMonitorMessage({ ...monitorRow, ...row }, result, detail));

const lineOf = (m: AgentMessage) => mount(<ChatProvenanceLine provenance={causeForTriggerMessage(m, () => null)!} />, { path: "/threads/thr_m" });
const card = () => document.querySelector<HTMLElement>('[data-slot="cause-details"]');
const trigger = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-slot="cause-details-trigger"]')!;
const open = (host: HTMLElement) => act(() => { trigger(host).click(); });
const part = (slot: string) => card()?.querySelector(`[data-slot="${slot}"]`)?.textContent ?? null;
const blocks = () => [...card()!.querySelectorAll('[data-slot="cause-details-block"]')].map((b) => [
  b.querySelector('[data-slot="cause-details-block-label"]')!.textContent,
  b.querySelector("pre")!.textContent
]);
test("a command that kept failing shows its last error; one that timed out its exit code, output and error output", () => {
  const failing = lineOf(commandEvent("failing", { error: "exit code 2\nlink checker: config missing" }));
  open(failing.host);
  expect(part("cause-details-title")).toBe("Link check on the notes · failed 5 runs in a row");
  expect(blocks()).toEqual([["Command", "bun scripts/check-links.ts docs/notes.md"], ["Last error", "exit code 2\nlink checker: config missing"]]);
  runCleanups();
  const timedOut = lineOf(commandEvent("timeout", { exitCode: 1, output: "checked 12 links", stderr: "warning: slow host" }));
  open(timedOut.host);
  expect(part("cause-details-meta")).toBe("Every 2m · Wakes when it succeeds · Exit code 1");
  expect(blocks()).toEqual([["Command", "bun scripts/check-links.ts docs/notes.md"], ["Output", "checked 12 links"], ["Error output", "warning: slow host"]]);
});

test("a command without a description is the card's title, and whole in a block too (the title is cut); an empty output is no block", () => {
  const { host } = lineOf(commandEvent("succeeded", { output: "" }, { description: null }));
  open(host);
  expect(part("cause-details-title")).toBe("bun scripts/check-links.ts docs/notes.md · succeeded");
  expect(card()!.querySelector('[data-slot="cause-details-title"] code')?.textContent).toBe("bun scripts/check-links.ts docs/notes.md");
  expect(blocks()).toEqual([["Command", "bun scripts/check-links.ts docs/notes.md"]]);
});

test("output that reads \"unavailable\" is output; only a pane the server could not read has no block", () => {
  const command = lineOf(commandEvent("succeeded", { output: "unavailable" }));
  open(command.host);
  expect(blocks()).toEqual([["Command", "bun scripts/check-links.ts docs/notes.md"], ["Output", "unavailable"]]);
  runCleanups();
  const pane = lineOf(paneEvent("settled", { status: "captured", text: "unavailable" }));
  open(pane.host);
  expect(blocks()).toEqual([["Last lines of the pane", "unavailable"]]);
});

// A card is drawn elsewhere on the page, but its events still pass up the
// transcript's tree: a wheel or a touch in it must not tell the transcript
// the reader scrolled away from the latest reply.
test("a wheel or a touch in the card does not reach the transcript around the line", async () => {
  for (const phone of [false, true]) {
    if (phone) onCleanup(fakePhoneWidth());
    const seen: string[] = [];
    const { host } = mount(
      <div onWheel={() => seen.push("wheel")} onTouchStart={() => seen.push("touchstart")} onTouchMove={() => seen.push("touchmove")}>
        <ChatProvenanceLine provenance={causeForTriggerMessage(paneEvent(), () => null)!} />
      </div>, { path: "/threads/thr_m" });
    open(host);
    if (phone) await settleUntil(() => card() !== null, "cause details sheet mounted");
    const inside = card()!.querySelector('[data-slot="cause-details-body"]')!;
    // The page's own Event: React reads the type, not the class.
    const PageEvent = inside.ownerDocument.defaultView!.Event;
    act(() => { for (const type of ["wheel", "touchstart", "touchmove"]) inside.dispatchEvent(new PageEvent(type, { bubbles: true })); });
    expect([phone, seen]).toEqual([phone, []]);
    runCleanups();
  }
});

// A schedule's wake, as the server writes it (renderScheduleWake): its line
// says a scheduled check found something; the card lists what it found and
// the check's output, without the words for the model.
const scheduleWake = (over: Partial<Parameters<typeof renderScheduleWake>[0]> = {}) => renderScheduleWake({
  name: "greenhouse daily check", id: "sch_preview01", timezone: "UTC", dueAt: "2026-11-04T09:00:00.000Z", ranAt: "2026-11-04T09:00:02.000Z",
  missed: 0, message: "2 new sensor findings", context: "WARN dry soil at bed-3/row-2\n  read by sensor north-3",
  items: [{ id: "sig:qwer", title: "Dry soil in bed 3", version: null }, { id: "sig:asdf", title: "Fan 2 not answering", version: null }], ...over
});

test("checks that ran while the thread was busy read as one card; missed due times are counted", () => {
  const joined = joinPendingWakes([
    scheduleWake({ missed: 2, items: [{ id: "sig:qwer", title: "Dry soil in bed 3", version: null }], context: "" }),
    scheduleWake({ message: "bed 5 at half its usual moisture", items: [], context: "moisture 12%" })
  ]);
  const { host } = lineOf(message("schedule", joined));
  open(host);
  expect(part("cause-details-meta")).toBe("greenhouse daily check · 2 missed, ran once");
  expect(blocks()).toEqual([["New items", "sig:qwer  Dry soil in bed 3"], ["Output", "moisture 12%"]]);
});

test("a check cut where it was read says so on its card, as the thread was told", () => {
  const cut = "[Cut: the first 3,000 of 9,876 characters. The whole text: /data/tool-output/thr_1/cut-ab12.txt]";
  const { host } = lineOf(message("schedule", scheduleWake({ fit: (body) => `${cut}\n\n${body.slice(0, 40)}` })));
  open(host);
  expect(part("cause-details-note")?.startsWith(`${cut}\n\n`)).toBe(true);
});
