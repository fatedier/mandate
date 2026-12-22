import { expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { WorkerActionsMenu } from "@/routes/window/WorkerActionsMenu";
import { mockFetch } from "../helpers/fetch.js";
import { mount, settle } from "../helpers/mount.js";
/** What the thread's panel always passes. */
const MENU = { pinned: false, onTogglePin: () => {}, onClose: () => {}, onArchived: () => {} };

async function openArchiveDialog(check: object, deleteResponse?: () => Response) {
  return openArchiveDialogWithCheck(() => new Response(JSON.stringify(check), { status: 200 }), deleteResponse);
}

async function openArchiveDialogWithCheck(checkResponse: () => Response, deleteResponse?: () => Response) {
  const calls: string[] = [];
  mockFetch(({ url, init }) => {
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url}`);
    if (method === "GET" && url.includes("/archive-check")) return checkResponse();
    if (method === "DELETE" && deleteResponse) return deleteResponse();
    return new Response(JSON.stringify({ ok: true, cleanupFailures: [] }), { status: 200 });
  });
  const { host } = mount(
    <MemoryRouter>
      <WorkerActionsMenu {...MENU} workerId="f1" workerName="Alpha" workerMode="new-branch-new-worktree" branch="fix-x" hasWorktree />
    </MemoryRouter>
  );
  const trigger = host.querySelector<HTMLButtonElement>('[aria-label="Worker actions"]')!;
  act(() => {
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
  });
  await settle();
  const archiveItem = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((n) => n.textContent?.includes("Archive"))!;
  act(() => { archiveItem.click(); });
  await settle(10);
  return { calls };
}

test("archive dialog shows the findings and sends confirmed when the user archives anyway", async () => {
  const { calls } = await openArchiveDialog({
    dirtyFiles: 0, unmergedCommits: 4, branch: "fix-x", baseRef: "origin/master",
    findings: ['Branch "fix-x" has 4 commits not in origin/master.']
  });
  const alert = document.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain('Branch "fix-x" has 4 commits not in origin/master.');
  const button = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === "Archive anyway")!;
  expect(button === undefined).toBe(false);
  await act(async () => { button.click(); await new Promise((r) => setTimeout(r, 10)); });
  const del = calls.find((c) => c.startsWith("DELETE "))!;
  expect(del).toContain("confirmed=true");
});

test("a refusal found after the dialog opened shows its findings and offers Archive anyway", async () => {
  // Clean when the dialog opened; the worker dirtied the worktree before the click.
  const fresh = { dirtyFiles: 2, unmergedCommits: 0, branch: "fix-x", baseRef: "main", findings: ["2 uncommitted files in the worktree."] };
  let deletes = 0;
  const { calls } = await openArchiveDialog(
    { dirtyFiles: 0, unmergedCommits: 0, branch: "fix-x", baseRef: "main", findings: [] },
    () => (++deletes === 1
      ? new Response(JSON.stringify({ error: "2 uncommitted files in the worktree.", check: fresh }), { status: 409 })
      : new Response(JSON.stringify({ ok: true, cleanupFailures: [] }), { status: 200 }))
  );
  const plain = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === "Archive")!;
  await act(async () => { plain.click(); await new Promise((r) => setTimeout(r, 10)); });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("2 uncommitted files in the worktree.");
  const anyway = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === "Archive anyway");
  expect(anyway === undefined).toBe(false);
  await act(async () => { anyway!.click(); await new Promise((r) => setTimeout(r, 10)); });
  expect(calls.filter((c) => c.startsWith("DELETE ")).map((c) => c.includes("confirmed=true"))).toStrictEqual([false, true]);
});

test("Retry runs the check again, and a clean answer clears the failure", async () => {
  let checks = 0;
  const { calls } = await openArchiveDialogWithCheck(() => (++checks === 1
    ? Response.json({ error: "git status timed out" }, { status: 502 })
    : Response.json({ dirtyFiles: 0, unmergedCommits: 0, branch: "fix-x", baseRef: "main", findings: [] })));
  const failed = document.querySelector('[data-slot="inline-error"]')!;
  const retry = Array.from(failed.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === "Retry")!;
  await act(async () => { retry.click(); await new Promise((r) => setTimeout(r, 10)); });
  expect(calls.filter((c) => c.includes("/archive-check")).length).toBe(2);
  expect(document.querySelector('[data-slot="inline-error"]') === null).toBe(true);
  expect(document.querySelector('[role="alert"]') === null).toBe(true);
});

/** The menu for a worker with a worktree and branch of its own, archive checks answered by `check`. */
function mountArchivable(check: () => Response | Promise<Response>) {
  mockFetch(({ url, init }) => {
    if ((init?.method ?? "GET") === "GET" && url.includes("/archive-check")) return check();
    return new Response(JSON.stringify({ ok: true, cleanupFailures: [] }), { status: 200 });
  });
  const { host } = mount(
    <MemoryRouter>
      <WorkerActionsMenu {...MENU} workerId="f1" workerName="Alpha" workerMode="new-branch-new-worktree" branch="fix-x" hasWorktree />
    </MemoryRouter>
  );
  return async () => {
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="Worker actions"]')!;
    act(() => { trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })); });
    await settle();
    const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((n) => n.textContent?.includes("Archive"))!;
    act(() => { item.click(); });
    await settle(10);
  };
}
const dialogButton = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === label);
const CLEAN = { dirtyFiles: 0, unmergedCommits: 0, branch: "fix-x", baseRef: "main", findings: [] };

test("reopening the dialog puts the cleanup choices back to their defaults", async () => {
  const openDialog = mountArchivable(() => Response.json(CLEAN));
  await openDialog();
  const removeWorktree = () => Array.from(document.querySelectorAll<HTMLLabelElement>("label")).find((l) => l.textContent?.includes("Remove worktree"))!.querySelector("input")!;
  expect(removeWorktree().checked).toBe(true);
  act(() => { removeWorktree().click(); });
  expect(removeWorktree().checked).toBe(false);
  act(() => { dialogButton("Cancel")!.click(); });
  await settle(10);
  await openDialog();
  expect(removeWorktree().checked).toBe(true);
});
