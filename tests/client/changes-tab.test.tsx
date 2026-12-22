import { describe, expect, test } from "bun:test";
import { act, StrictMode, type ReactNode } from "react";
import type {
  WorkerChangedFileDto,
  WorkerChangesFileResponse,
  WorkerChangesResponse,
  WorkItemDto
} from "@shared/api-contracts";
import { ChangesTab } from "@/routes/window/changes/ChangesTab";
import { useWorkItemsStore } from "@/store/work-items";
import { useWorkerPlansStore } from "@/store/worker-plans";
import { emptyPlan } from "@shared/api/plans";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";
import { mockFetch, withFetch } from "../helpers/fetch.js";
import { mount, mountAsync, type Mounted, settle, settleRounds } from "../helpers/mount.js";

let view: Mounted | null = null;
let container: HTMLElement | null = null;

function render(node: ReactNode): void {
  view = mount(node);
  container = view.host;
}

function fileDto(path: string): WorkerChangedFileDto {
  return {
    path,
    oldPath: null,
    status: "M",
    additions: 1,
    deletions: 1,
    binary: false,
    uncommitted: false,
    untracked: false
  };
}

const LIST: WorkerChangesResponse = {
  compare: "head",
  baseRef: "HEAD",
  mergeBase: "abc123",
  head: "def456",
  files: [fileDto("src/a.ts"), fileDto("src/b.ts")],
  totalAdditions: 2,
  totalDeletions: 2
};

function patchFor(path: string): string {
  const token = path.endsWith("a.ts") ? "alpha-line" : "beta-line";
  return ["--- a/x", "+++ b/x", "@@ -1,1 +1,1 @@", `-old-${token}`, `+new-${token}`].join("\n");
}

function routedFetch(url: string): Response {
  if (url.includes("/changes/file")) {
    const path = new URL(url, "http://localhost").searchParams.get("path") ?? "";
    const body: WorkerChangesFileResponse = {
      path,
      patch: patchFor(path),
      truncated: false,
      binary: false
    };
    return Response.json(body);
  }
  return Response.json(LIST);
}

describe("ChangesTab load errors", () => {
  test("any other failure is \"Couldn't load changes.\" with the server's reason below", async () => {
    await withFetch(
      () => Response.json({ error: "git diff failed" }, { status: 500 }),
      async () => {
        render(<ChangesTab workerId="f1" />);
        await settleRounds();
        const alert = container!.querySelector('[data-slot="inline-error"]')!;
        expect(alert.querySelector("span")!.textContent).toBe("Couldn't load changes.");
        expect(alert.querySelector("p")!.textContent).toBe("git diff failed");
      }
    );
  });

});

/**
 * Which comparison the tab asks for.
 *
 * Uncommitted is the default because the branch comparison needs a base ref and
 * a base ref goes stale: it then lists far more files than the work touched,
 * and errors outright on a branch orphaned by a history rewrite. What is being
 * changed right now cannot be wrong.
 */
describe("ChangesTab comparison mode", () => {
  test("the empty state says which question came back empty", async () => {
    await withFetch(
      ({ url }) =>
        url.includes("/changes/file")
          ? routedFetch(url)
          : Response.json({ ...LIST, files: [], totalAdditions: 0, totalDeletions: 0 }),
      async () => {
        render(<ChangesTab workerId="f1" />);
        await settleRounds();
        expect(container!.textContent).toContain("Nothing uncommitted");
      }
    );
  });
});

function click(selector: string): void {
  const button = container!.querySelector<HTMLButtonElement>(selector);
  expect(!!button).toBe(true);
  act(() => button!.click());
}

function chooseFile(path: string): void {
  if (container!.querySelector('[aria-label="Back to changed files"]')) {
    click('[aria-label="Back to changed files"]');
  }
  click(`[id="change-${path}"]`);
}

function chooseComparison(label: string): void {
  const button = [...container!.querySelectorAll("button")].find((b) => b.textContent === label);
  expect(!!button).toBe(true);
  act(() => button!.click());
}

function patchResponse(path: string, revision: string): Response {
  return Response.json({ path, patch: `@@ -1 +1 @@\n-old\n+${revision}-${path}\n`, truncated: false, binary: false });
}

const detailText = () => container!.querySelector('[aria-label="File diff"]')?.textContent ?? "";

describe("ChangesTab diff lifetime", () => {
  for (const pending of [false, true]) {
    test(`reuses ${pending ? "in-flight" : "completed"} patches when returning to a file under StrictMode`, async () => {
      const held = Promise.withResolvers<Response>();
      const paths: string[] = [];
      await withFetch(({ url }) => {
        if (!url.includes("/changes/file")) return Response.json(LIST);
        const path = new URL(url, "http://localhost").searchParams.get("path")!;
        paths.push(path);
        return pending && path === "src/a.ts" ? held.promise : routedFetch(url);
      }, async () => {
        render(<StrictMode><ChangesTab workerId="f1" /></StrictMode>);
        await settleRounds();
        chooseFile("src/b.ts");
        await settleRounds();
        expect(detailText()).toContain("beta-line");
        chooseFile("src/a.ts");
        if (!pending) expect(detailText()).toContain("alpha-line");
        await settleRounds();
        expect(paths).toStrictEqual(["src/a.ts", "src/b.ts"]);
        if (pending) {
          await act(async () => { held.resolve(patchResponse("src/a.ts", "resolved")); });
          expect(detailText()).toContain("resolved-src/a.ts");
        }
        expect(detailText()).not.toContain("beta-line");
      });
    });
  }

  for (const mobile of [false, true]) {
    test(`refresh invalidates all patches at the same HEAD on ${mobile ? "mobile" : "desktop"}`, async () => {
      const restore = mobile ? fakePhoneWidth() : () => {};
      let revision = "before";
      let listRequests = 0;
      const patchRequests: string[] = [];
      try {
        await withFetch(({ url }) => {
          if (!url.includes("/changes/file")) { listRequests++; return Response.json(LIST); }
          const path = new URL(url, "http://localhost").searchParams.get("path")!;
          patchRequests.push(`${revision}:${path}`);
          return patchResponse(path, revision);
        }, async () => {
          render(<ChangesTab workerId="f1" />);
          await settleRounds();
          chooseFile("src/a.ts");
          await settleRounds();
          chooseFile("src/b.ts");
          await settleRounds();
          chooseFile("src/a.ts");
          await settleRounds();
          revision = "after";
          click('[aria-label="Refresh changes"]');
          expect(container!.querySelector<HTMLButtonElement>('[aria-label="Refreshing changes"]')?.disabled).toBe(true);
          await settleRounds();
          expect(detailText()).toContain("after-src/a.ts");
          expect(detailText()).not.toContain("before");
          chooseFile("src/b.ts");
          await settleRounds();
          expect(detailText()).toContain("after-src/b.ts");
          expect(patchRequests).toStrictEqual(["before:src/a.ts", "before:src/b.ts", "after:src/a.ts", "after:src/b.ts"]);
          expect(listRequests).toBe(2);
        });
      } finally { restore(); }
    });
  }

  for (const lateFailure of [false, true]) {
    test(`comparison changes ignore an obsolete list ${lateFailure ? "failure" : "success"}`, async () => {
      const branch = Promise.withResolvers<Response>();
      let branchSignal: AbortSignal | null | undefined;
      const patchModes: string[] = [];
      await withFetch(({ url, init }) => {
        const mode = new URL(url, "http://localhost").searchParams.get("compare")!;
        if (url.includes("/changes/file")) {
          patchModes.push(mode);
          return patchResponse("src/a.ts", mode);
        }
        if (mode === "branch") { branchSignal = init?.signal; return branch.promise; }
        return Response.json(LIST);
      }, async () => {
        render(<ChangesTab workerId="f1" />);
        await settleRounds();
        chooseComparison("Since base");
        await settleRounds();
        expect(branchSignal?.aborted).toBe(false);
        chooseComparison("Uncommitted");
        expect(branchSignal?.aborted).toBe(true);
        await settleRounds();
        await act(async () => {
          if (lateFailure) branch.reject(new Error("obsolete error"));
          else branch.resolve(Response.json({ ...LIST, compare: "branch", baseRef: "obsolete-base" }));
        });
        expect(detailText()).toContain("head-src/a.ts");
        expect(container!.textContent).not.toContain("obsolete");
        expect(patchModes).toStrictEqual(["head", "head"]);
      }, { ignoreAbort: true });
    });
  }

  for (const holdPatch of [false, true]) {
    test(`leaving the page aborts the pending ${holdPatch ? "patch" : "list"} and reopening starts fresh`, async () => {
      const held = Promise.withResolvers<Response>();
      let signal: AbortSignal | null | undefined;
      let reopened = false;
      await withFetch(({ url, init }) => {
        if (!reopened && url.includes("/changes/file") === holdPatch) {
          signal = init?.signal;
          return held.promise;
        }
        return routedFetch(url);
      }, async () => {
        render(<ChangesTab workerId="f1" />);
        await settleRounds();
        expect(signal?.aborted).toBe(false);
        view!.rerender(null);
        expect(signal?.aborted).toBe(true);
        reopened = true;
        view!.rerender(<ChangesTab workerId="f1" />);
        await settleRounds();
        await act(async () => { held.resolve(holdPatch ? patchResponse("src/a.ts", "obsolete") : Response.json({ ...LIST, files: [] })); });
        expect(detailText()).toContain("alpha-line");
        expect(container!.textContent).not.toContain("obsolete");
      }, { ignoreAbort: true });
    });
  }

  test("a patch that fails to load says so and its Retry fetches it again", async () => {
    let attempts = 0;
    await withFetch(({ url }) => {
      if (!url.includes("/changes/file")) return Response.json(LIST);
      attempts++;
      return attempts === 1 ? new Response(null, { status: 503 }) : routedFetch(url);
    }, async () => {
      render(<ChangesTab workerId="f1" />);
      await settleRounds();
      const alert = container!.querySelector('[aria-label="File diff"] [data-slot="inline-error"]')!;
      expect(alert.textContent).toContain("Couldn't load this file's changes.");
      expect(alert.textContent).toContain("patch fetch failed (503)");
      act(() => alert.querySelector("button")!.click());
      await settleRounds();
      expect(detailText()).toContain("alpha-line");
      expect(attempts).toBe(2);
    });
  });

  test("failed patches are retryable and binary files never fetch a patch", async () => {
    let attempts = 0;
    await withFetch(({ url }) => {
      if (!url.includes("/changes/file")) return Response.json({ ...LIST, files: [LIST.files[0], { ...LIST.files[1], binary: true }] });
      attempts++;
      return attempts === 1 ? new Response(null, { status: 503 }) : routedFetch(url);
    }, async () => {
      render(<ChangesTab workerId="f1" />);
      await settleRounds();
      expect(detailText()).toContain("patch fetch failed (503)");
      chooseFile("src/b.ts");
      await settleRounds();
      expect(detailText()).toContain("Binary file");
      expect(attempts).toBe(1);
      chooseFile("src/a.ts");
      await settleRounds();
      expect(detailText()).toContain("alpha-line");
      expect(detailText()).not.toContain("failed");
      expect(attempts).toBe(2);
    });
  });
});

for (const automatic of [false, true]) {
  test(`a slow ${automatic ? "work-item" : "manual"} refresh keeps displayed patches usable until replacement`, async () => {
    const originalItems = useWorkItemsStore.getState().items;
    const item: WorkItemDto = {
      id: "refresh-item", workerId: "f1", projectId: "p1", title: "Changes",
      lastActivityAt: "2026-09-15T00:00:00Z",
      createdAt: "2026-09-15T00:00:00Z", updatedAt: "2026-09-15T00:00:00Z",
      failedAt: null, failedMessage: null, failedKind: null
    };
    useWorkItemsStore.setState({ items: new Map([[item.id, item]]) });
    const refresh = Promise.withResolvers<Response>();
    const nextList = { ...LIST, files: [...LIST.files, fileDto("src/c.ts")] };
    let listRequests = 0;
    const patches: string[] = [];
    let revision = "before";
    try {
      await withFetch(({ url }) => {
        if (!url.includes("/changes/file")) return ++listRequests === 1 ? Response.json(nextList) : refresh.promise;
        const path = new URL(url, "http://localhost").searchParams.get("path")!;
        patches.push(path);
        return patchResponse(path, revision);
      }, async () => {
        render(<ChangesTab workerId="f1" />);
        await settleRounds();
        chooseFile("src/b.ts");
        await settleRounds();
        if (automatic) act(() => useWorkerPlansStore.getState().upsert({ ...emptyPlan("f1"), conclusion: "Shipped", updatedAt: "2026-09-15T00:00:03Z" }));
        else click('[aria-label="Refresh changes"]');
        await settleRounds();
        expect(listRequests).toBe(2);
        chooseFile("src/a.ts");
        expect(detailText()).toContain("before-src/a.ts");
        chooseFile("src/b.ts");
        expect(detailText()).toContain("before-src/b.ts");
        expect(patches).toStrictEqual(["src/a.ts", "src/b.ts"]);
        chooseFile("src/c.ts");
        await settleRounds();
        expect(detailText()).toContain("before-src/c.ts");
        expect(patches).toStrictEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
        revision = "after";
        await act(async () => { refresh.resolve(Response.json(nextList)); });
        await settleRounds();
        expect(detailText()).toContain("after-src/c.ts");
        expect(patches).toStrictEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/c.ts"]);
      });
    } finally {
      act(() => useWorkItemsStore.setState({ items: originalItems }));
      act(() => useWorkerPlansStore.setState({ plans: new Map() }));
    }
  });
}

// A worker made to work in the project's own directory has no branch of its
// own, and so no base: its Changes show what is uncommitted and offer no
// choice of comparison, in any of the tab's states.
describe("ChangesTab for a worker with no branch of its own", () => {
  const toggle = () => container!.querySelector('[role="group"][aria-label="Compare against"]');
  const asked: string[] = [];
  const listed = ({ url }: { url: string }) => { asked.push(url); return routedFetch(url); };

  test("the list is shown with no choice of comparison, and only what is uncommitted is ever asked for", async () => {
    asked.length = 0;
    await withFetch(listed, async () => {
      render(<ChangesTab workerId="f1" uncommittedOnly />);
      await settleRounds();
      expect(container!.textContent).toContain("alpha-line");
      expect(toggle() === null).toBe(true);
      expect(container!.textContent).not.toContain("Since base");
      expect(container!.textContent).not.toContain("Uncommitted");
      // Count, totals and Refresh are still there.
      const toolbar = container!.querySelector('[data-slot="changes-toolbar"]')!;
      expect(toolbar.textContent).toContain("2 files");
      expect(toolbar.querySelector("button")).not.toBeNull();
      expect(asked.length).toBeGreaterThan(0);
      expect(asked.filter((url) => url.includes("compare=branch"))).toStrictEqual([]);
    });
  });
});

describe("ChangesTab on a phone: the list, then one file at a time", () => {
  /** Spelled out in full rather than partially. */
  function file(path: string, over: Partial<WorkerChangedFileDto> = {}): WorkerChangedFileDto {
    return {
      path,
      oldPath: null,
      status: "M",
      additions: 31,
      deletions: 12,
      binary: false,
      uncommitted: false,
      untracked: false,
      ...over
    };
  }

  const CHANGES: WorkerChangesResponse = {
    compare: "head",
    baseRef: "main",
    mergeBase: "abc1234",
    head: "def5678",
    files: [
      file("src/client/routes/window/chat/MobileChatSheet.tsx"),
      file("tests/mobile-chat-sheet.test.tsx", { status: "A", additions: 432, deletions: 0 })
    ],
    totalAdditions: 463,
    totalDeletions: 12
  };

  const PATCH = {
    path: "x",
    patch: "@@ -27,1 +27,1 @@\n-old line\n+new line\n",
    truncated: false,
    binary: false
  };

  function stubFetch() {
    mockFetch(({ url }) => {
      // Real shapes (src/shared/api/routes.ts:31,90):
      //   list  /api/workers/:id/changes
      //   patch /api/workers/:id/changes/file?path=...
      // Match on the path segment, not on "file" anywhere in the URL — the
      // ?path= query carries file names and would match by accident.
      const body = url.includes("/changes/file") ? PATCH : CHANGES;
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    });
  }

  /** Every test mounts *inside* its `try`, with the handle declared before it.
   *  bun runs all 224 test files in one process, so a mount that throws between
   *  `fakePhoneWidth()` and the `try` would skip the restore and leak a 390px
   *  `window.innerWidth` into every later file — where it surfaces as a failure
   *  with no visible connection to this one. */
  type TabView = Awaited<ReturnType<typeof mountTab>>;

  /** The tab, loaded, with `open` chosen from its list when given. */
  async function mountTab(open: string | null) {
    const view = await mountAsync(<ChangesTab workerId="wkr_1" />);
    // the loader is deferred a tick on purpose (repo idiom); let it land
    await settle();
    if (open) {
      act(() => { view.host.querySelector<HTMLElement>(`[id="change-${open}"]`)!.click(); });
      await settle();
    }
    return view;
  }

  test("mobile next/prev step through files and stop at the ends", async () => {
    stubFetch();
    const restore = fakePhoneWidth();
    let view: TabView | null = null;
    try {
      view = await mountTab("src/client/routes/window/chat/MobileChatSheet.tsx");
      const prev = view.host.querySelector('[aria-label="Previous file"]') as HTMLButtonElement;
      const next = view.host.querySelector('[aria-label="Next file"]') as HTMLButtonElement;
      expect(prev.disabled).toBe(true);
      expect(next.disabled).toBe(false);
      act(() => { next.click(); });
      expect(view.host.textContent).toContain("2/2");
      const next2 = view.host.querySelector('[aria-label="Next file"]') as HTMLButtonElement;
      expect(next2.disabled).toBe(true);
    } finally {
      view?.unmount();
      restore();
    }
  });

});
