import { expect, test } from "bun:test";
import { act } from "react";
import { useStandalonePaneLookup } from "../../src/client/routes/terminal/useStandalonePaneLookup.js";
import { mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle, settleUntil } from "../helpers/mount.js";

const lookup = (currentCommand: string, foreground: string[], paneId = "%64") => ({
  paneId, sessionName: "project-4", windowName: "work-2", windowId: "@4", windowIndex: 4, paneIndex: 0,
  active: true, currentCommand, currentPath: "/tmp", paneWidth: 91, paneHeight: 20, projectId: null,
  foregroundProcesses: foreground.map((command) => ({ command }))
});

let seen: { status: string; command: string | undefined; foreground: string[] } | null = null;
/** Each state the page has settled on, in order ("found <program>", "error",
 *  "missing"): a slow run can land two reads between two looks, and the last
 *  one alone would hide the first. */
let shown: string[] = [];
let lastError: string | null = null;
let retry: () => void = () => {};
function Probe({ refreshMs }: { refreshMs: number }) {
  const result = useStandalonePaneLookup({ enabled: true, paneId: "%64", refreshMs });
  const { pane, status } = result;
  seen = { status, command: pane?.currentCommand, foreground: (pane?.foregroundProcesses ?? []).map((p) => p.command ?? "") };
  const mark = status === "found" ? `found ${pane?.currentCommand}` : status;
  if (status !== "loading" && status !== "idle" && shown.at(-1) !== mark) shown.push(mark);
  lastError = result.error;
  retry = result.retry;
  return null;
}

async function mount(refreshMs: number) {
  shown = [];
  await mountAsync(<Probe refreshMs={refreshMs} />);
  await settle(10);
}

test("a pane page opened on a shell learns that its program became codex behind node", async () => {
  const answers = [lookup("zsh", ["-zsh"]), lookup("node", ["node /opt/homebrew/bin/codex"])];
  mockFetch(() => Response.json(answers.length > 1 ? answers.shift() : answers[0]));
  await mount(10);
  await settleUntil(() => shown.includes("found node"), "the read after the program changed");
  expect(shown).toStrictEqual(["found zsh", "found node"]);
  expect(seen).toEqual({ status: "found", command: "node", foreground: ["node /opt/homebrew/bin/codex"] });
});

test("a refresh that fails keeps what the page knew instead of calling the pane missing", async () => {
  const calls = mockFetch((_call, index) => {
    if (index === 0) return Response.json(lookup("codex", ["codex"]));
    throw new Error("offline");
  });
  await mount(10);
  // A third read is asked for only once the failed second one is handled.
  await settleUntil(() => calls.length > 2, "the failed refresh to be handled");
  expect(shown).toStrictEqual(["found codex"]);
  expect(seen).toEqual({ status: "found", command: "codex", foreground: ["codex"] });
});

test("a later read that says the pane is gone leaves the page as it was", async () => {
  const calls = mockFetch((_call, index) =>
    index === 0 ? Response.json(lookup("codex", ["codex"])) : Response.json({ error: "pane not found" }, { status: 404 }));
  await mount(10);
  await settleUntil(() => calls.length > 2, "the 404 to be handled");
  expect(shown).toStrictEqual(["found codex"]);
  expect(seen).toEqual({ status: "found", command: "codex", foreground: ["codex"] });
});

test("a first read that cannot reach Mandate is an error with its reason, not a missing pane, and it can retry", async () => {
  mockFetch((_call, index) => {
    if (index === 0) throw new TypeError("Failed to fetch");
    return Response.json(lookup("zsh", ["-zsh"]));
  });
  await mount(60_000);
  await settleUntil(() => seen?.status === "error", "the first read");
  expect(lastError).toBe("Failed to fetch");
  act(() => retry());
  await settleUntil(() => seen?.status === "found", "the retry's answer");
  expect(seen).toEqual({ status: "found", command: "zsh", foreground: ["-zsh"] });
  expect(lastError).toBeNull();
});

test("a Retry loads again until its answer", async () => {
  let answer: (() => void) | null = null;
  mockFetch((_call, index) => index === 0
    ? Response.json({ error: "tmux server not running" }, { status: 500 })
    : new Promise<Response>((resolve) => { answer = () => resolve(Response.json(lookup("zsh", ["-zsh"]))); }));
  await mount(60_000);
  await settleUntil(() => seen?.status === "error", "the first read");
  act(() => retry());
  // Held until answered: the read is asked for, and the page loads meanwhile.
  await settleUntil(() => answer !== null, "the retry's read");
  await settle(10);
  expect(seen!.status).toBe("loading");
  answer!();
  await settleUntil(() => seen?.status === "found", "the retry's answer");
  expect(seen).toEqual({ status: "found", command: "zsh", foreground: ["-zsh"] });
});

test("until a pane has been found, a later answer counts: an unreachable first read, then a 404, is a missing pane", async () => {
  mockFetch((_call, index) => {
    if (index === 0) throw new TypeError("Failed to fetch");
    return Response.json({ error: "pane not found" }, { status: 404 });
  });
  await mount(10);
  await settleUntil(() => shown.includes("missing"), "the 404 after the failed read");
  expect(shown).toStrictEqual(["error", "missing"]);
  expect(lastError).toBeNull();
});

test("until a pane has been found, a later read that finds it shows it", async () => {
  mockFetch((_call, index) => {
    if (index === 0) throw new TypeError("Failed to fetch");
    return Response.json(lookup("zsh", ["-zsh"]));
  });
  await mount(10);
  await settleUntil(() => shown.includes("found zsh"), "the read that finds the pane");
  expect(shown).toStrictEqual(["error", "found zsh"]);
  expect(seen).toEqual({ status: "found", command: "zsh", foreground: ["-zsh"] });
});

test("a missing pane stays missing when a later read gets no answer", async () => {
  const calls = mockFetch((_call, index) => {
    if (index === 0) return Response.json({ error: "pane not found" }, { status: 404 });
    throw new TypeError("Failed to fetch");
  });
  await mount(10);
  await settleUntil(() => calls.length > 2, "the failed read after the 404 to be handled");
  expect(shown).toStrictEqual(["missing"]);
  expect(lastError).toBeNull();
});


// The page moves between Sessions panes in place (the switcher, Recent): the
// hook lives on, holding what it read for the previous pane.
async function moveInPlace(first: () => Response) {
  let answerSecond: (() => void) | null = null;
  mockFetch((call) => call.url.endsWith(encodeURIComponent("%64"))
    ? first()
    : new Promise<Response>((resolve) => {
        answerSecond = () => resolve(Response.json(lookup("vim", ["vim"], "%65")));
      }));
  const renders: Array<{ routed: string; pane: string | undefined; window: string | undefined; status: string; error: string | null }> = [];
  function Routed({ paneId }: { paneId: string }) {
    const r = useStandalonePaneLookup({ enabled: true, paneId, refreshMs: 60_000 });
    renders.push({ routed: paneId, pane: r.pane?.paneId, window: r.windowData?.windowName, status: r.status, error: r.error });
    return null;
  }
  const mounted = await mountAsync(<Routed paneId="%64" />);
  await settleUntil(() => ["found", "missing", "error"].includes(renders.at(-1)?.status ?? ""), "the first pane's read");
  const before = renders.at(-1);
  mounted.rerender(<Routed paneId="%65" />);
  // The second pane's read is asked for and held: what the page says meanwhile.
  await settleUntil(() => answerSecond !== null, "the second pane's read");
  await settle(10);
  const waiting = renders.filter((r) => r.routed === "%65");
  answerSecond!();
  await settleUntil(() => renders.at(-1)?.routed === "%65" && renders.at(-1)?.status === "found", "the second pane's answer");
  return { before, waiting, after: renders.at(-1) };
}

test("moving to another pane, nothing of the previous pane is said for it until its own read answers", async () => {
  const { before, waiting, after } = await moveInPlace(() => Response.json(lookup("zsh", ["-zsh"])));
  expect(before).toEqual({ routed: "%64", pane: "%64", window: "work-2", status: "found", error: null });
  expect(waiting.length).toBeGreaterThan(0);
  for (const render of waiting) expect(render).toEqual({ routed: "%65", pane: undefined, window: undefined, status: "loading", error: null });
  expect(after).toEqual({ routed: "%65", pane: "%65", window: "work-2", status: "found", error: null });
});

test("moving on from a missing or failed pane, the next one loads instead of taking its verdict", async () => {
  const fromMissing = await moveInPlace(() => Response.json({ error: "pane not found" }, { status: 404 }));
  expect(fromMissing.before!.status).toBe("missing");
  for (const render of fromMissing.waiting) expect(render.status).toBe("loading");
  expect(fromMissing.after!.status).toBe("found");
  const fromFailed = await moveInPlace(() => Response.json({ error: "tmux server not running" }, { status: 500 }));
  expect(fromFailed.before).toMatchObject({ status: "error", error: "tmux server not running" });
  for (const render of fromFailed.waiting) expect(render).toMatchObject({ status: "loading", error: null });
  expect(fromFailed.after!.status).toBe("found");
});

test("a hidden terminal tab pauses pane polling after the initial read, preserves pane identity on identical responses, and refreshes without reloading when shown again", async () => {
  let command = "zsh";
  const calls = mockFetch(() => Response.json(lookup(command, [command])));
  const statuses: string[] = [];
  const panes: Array<object | null | undefined> = [];
  let latestResumeSeq = 0;
  function ActiveProbe({ active }: { active: boolean }) {
    const result = useStandalonePaneLookup({ enabled: true, active, paneId: "%64", refreshMs: 15 });
    statuses.push(result.status);
    panes.push(result.pane);
    latestResumeSeq = result.resumeSeq;
    return null;
  }

  const mounted = await mountAsync(<ActiveProbe active />);
  await settleUntil(() => statuses.includes("found"), "the initial pane read");
  const firstPane = panes.at(-1);
  // Wait for at least one identical poll and confirm pane object identity stays stable.
  const callsAfterInitial = calls.length;
  await settleUntil(() => calls.length > callsAfterInitial, "an identical refresh poll");
  await settle(15);
  expect(panes.at(-1)).toBe(firstPane);
  expect(latestResumeSeq).toBe(0);

  // Hide the tab: polling pauses.
  mounted.rerender(<ActiveProbe active={false} />);
  await settle(20);
  const callsWhileHidden = calls.length;
  await settle(80);
  expect(calls.length).toBe(callsWhileHidden);

  // Show the tab again: refreshes immediately without flashing back to "loading".
  command = "vim";
  const statusCountBeforeShow = statuses.length;
  mounted.rerender(<ActiveProbe active />);
  await settleUntil(() => calls.length > callsWhileHidden, "the refresh on becoming active");
  await settle(20);
  expect(statuses.slice(statusCountBeforeShow)).not.toContain("loading");
  expect((panes.at(-1) as { currentCommand?: string } | undefined)?.currentCommand).toBe("vim");
  expect(latestResumeSeq).toBe(1);
});

test("a background browser tab pauses pane polling and resumes immediately when visible again", async () => {
  let visibility: DocumentVisibilityState = "visible";
  const descriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  try {
    let command = "zsh";
    const calls = mockFetch(() => Response.json(lookup(command, [command])));
    let latestCommand: string | undefined;
    function VisibilityProbe() {
      const result = useStandalonePaneLookup({ enabled: true, active: true, paneId: "%64", refreshMs: 15 });
      latestCommand = result.pane?.currentCommand;
      return null;
    }

    await mountAsync(<VisibilityProbe />);
    await settleUntil(() => latestCommand === "zsh", "initial fetch");

    visibility = "hidden";
    act(() => { document.dispatchEvent(new window.Event("visibilitychange")); });
    await settle(20);
    const callsWhileHidden = calls.length;
    await settle(80);
    expect(calls.length).toBe(callsWhileHidden);

    command = "htop";
    visibility = "visible";
    act(() => { document.dispatchEvent(new window.Event("visibilitychange")); });
    await settleUntil(() => latestCommand === "htop", "immediate refresh on visibility restore");
    expect(calls.length).toBeGreaterThan(callsWhileHidden);
  } finally {
    if (descriptor) Object.defineProperty(document, "visibilityState", descriptor);
    else delete (document as unknown as { visibilityState?: unknown }).visibilityState;
  }
});

test("a failed resume lookup backs off to refreshMs instead of looping immediately, and still bumps resumeSeq once recovery succeeds", async () => {
  let shouldFail = false;
  const calls = mockFetch(() => {
    if (shouldFail) throw new TypeError("Failed to fetch");
    return Response.json(lookup("zsh", ["-zsh"]));
  });
  let latestStatus = "";
  let latestResumeSeq = 0;
  function BackoffProbe({ active, refreshMs }: { active: boolean; refreshMs: number }) {
    const result = useStandalonePaneLookup({ enabled: true, active, paneId: "%64", refreshMs });
    latestStatus = result.status;
    latestResumeSeq = result.resumeSeq;
    return null;
  }

  const mounted = await mountAsync(<BackoffProbe active refreshMs={60_000} />);
  await settleUntil(() => latestStatus === "found", "initial lookup");
  expect(calls.length).toBe(1);

  // Pause and resume while server is unreachable: only one failed attempt, no tight retry loop.
  mounted.rerender(<BackoffProbe active={false} refreshMs={60_000} />);
  shouldFail = true;
  mounted.rerender(<BackoffProbe active refreshMs={60_000} />);
  await settleUntil(() => calls.length === 2, "single resume attempt");
  await settle(60);
  expect(calls.length).toBe(2);
  expect(latestResumeSeq).toBe(0);
  mounted.unmount();

  // With a shorter polling interval, once the server recovers the scheduled poll bumps resumeSeq.
  shouldFail = false;
  latestStatus = "";
  latestResumeSeq = 0;
  const second = await mountAsync(<BackoffProbe active refreshMs={25} />);
  await settleUntil(() => latestStatus === "found", "second mount initial lookup");
  await settle(10);
  second.rerender(<BackoffProbe active={false} refreshMs={25} />);
  shouldFail = true;
  const callsBeforeSecondResume = calls.length;
  second.rerender(<BackoffProbe active refreshMs={25} />);
  await settleUntil(() => calls.length === callsBeforeSecondResume + 1, "failed resume attempt");
  await settle(5);
  shouldFail = false;
  await settleUntil(() => latestResumeSeq === 1, "scheduled retry succeeds and bumps resumeSeq");
});
