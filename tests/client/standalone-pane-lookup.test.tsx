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
