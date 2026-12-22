import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { toast } from "sonner";
import { FileView } from "@/routes/files/FileView";
import type { FileTarget } from "@/lib/file-link";
import type { FileDto } from "@shared/api-contracts";
import { mockFetch } from "../helpers/fetch.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { mountAsync, settleUntil } from "../helpers/mount.js";

// The file an agent linked, as the page shows it: its name, folder, time and
// size; Markdown and HTML as they read or as source; JSON formatted or as
// source; text with numbered lines and the linked ones marked; a large text
// in parts; an image, a PDF, anything else; and each refusal in its fixed
// words.

afterEach(() => { runCleanups(); });

const TODAY = new Date();
TODAY.setHours(10, 42, 0, 0);

function dto(over: Partial<FileDto> = {}): FileDto {
  return {
    path: "/tmp/project-1/docs/report.md", name: "report.md", folder: "/tmp/project-1/docs",
    size: 3174, modifiedAt: TODAY.toISOString(), kind: "markdown", text: "# Cache expiry\n\nSee ![shot](shot.png) and [the plan](plan.md#L4).\n", ...over
  };
}

/** Serves one file (or a refusal) for every read, and records the reads. */
function serve(answer: (url: URL) => Response) {
  const reads: URL[] = [];
  mockFetch(({ url }) => {
    const parsed = new URL(url, "http://mandate.test");
    reads.push(parsed);
    return answer(parsed);
  });
  return reads;
}

async function render(target: FileTarget, opts: { onClose?: () => void } = {}) {
  const { host } = await mountAsync(
    <MemoryRouter><FileView target={target} presentation="panel" onClose={opts.onClose} /></MemoryRouter>
  );
  await settleUntil(() => host.querySelector('[data-slot="file-meta"], [data-slot="file-view"] h2, [data-slot="file-view"] [data-slot="state-message"]') !== null, "the file read");
  return host;
}

const text = (host: HTMLElement, slot: string) => host.querySelector(`[data-slot="${slot}"]`)?.textContent ?? null;
const button = (host: HTMLElement, name: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === name || b.getAttribute("aria-label") === name) ?? null;
const press = async (el: Element | null) => {
  expect(el === null).toBe(false);
  await act(async () => { (el as HTMLElement).click(); });
};

// The desktop app's webview downloads nothing: the server puts a copy in
// Downloads, and the page says so.
test("in the desktop app Download puts a copy in Downloads and says so; a refusal says it couldn't save", async () => {
  (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
  onCleanup(() => { delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__; });
  const said: string[] = [];
  const { success, error } = toast;
  toast.success = ((message: unknown) => { said.push(`ok: ${String(message)}`); return ""; }) as typeof toast.success;
  toast.error = ((message: unknown) => { said.push(`error: ${String(message)}`); return ""; }) as typeof toast.error;
  onCleanup(() => { toast.success = success; toast.error = error; });
  let refuse = false;
  const saves: unknown[] = [];
  mockFetch(({ url, init }) => {
    if (new URL(url, "http://mandate.test").pathname === "/api/files/save") {
      saves.push(JSON.parse(String(init!.body)));
      return refuse ? Response.json({ error: "x", code: "missing" }, { status: 404 }) : Response.json({ path: "/Users/you/Downloads/leaders.csv" });
    }
    return Response.json(dto({ path: "/tmp/project-1/leaders.csv", name: "leaders.csv", folder: "/tmp/project-1", kind: "text", text: "id\n" }));
  });
  const host = await render({ path: "/tmp/project-1/leaders.csv" });
  const download = host.querySelector<HTMLElement>('[data-slot="file-download"]')!;
  expect([download.tagName, download.getAttribute("aria-label"), download.getAttribute("title")]).toEqual(["BUTTON", "Download", "Download"]);
  await press(download);
  await settleUntil(() => said.length === 1, "the toast");
  refuse = true;
  await press(download);
  await settleUntil(() => said.length === 2, "the second toast");
  expect([saves, said]).toStrictEqual([[{ path: "/tmp/project-1/leaders.csv" }, { path: "/tmp/project-1/leaders.csv" }], ["ok: Saved to Downloads", "error: Couldn't save the file."]]);
});

// A JSON file reads formatted first: only its spaces and line breaks change,
// every value as stored, each kind of token marked; Source is the file.
const JSON_TEXT = '{"qwerasdf":{"sig":"north|dry||bed-3","count":12,"moisture":0.120,"last_trace":1234567890123456789,"muted":false,"note":null,"tags":["a","b"]}}\n';
const JSON_FORMATTED = [
  "{",
  '  "qwerasdf": {',
  '    "sig": "north|dry||bed-3",',
  '    "count": 12,',
  '    "moisture": 0.120,',
  '    "last_trace": 1234567890123456789,',
  '    "muted": false,',
  '    "note": null,',
  '    "tags": [',
  '      "a",',
  '      "b"',
  "    ]",
  "  }",
  "}"
].join("\n");
const jsonFile = (over: Partial<FileDto> = {}) => dto({ path: "/tmp/data/known.json", name: "known.json", folder: "/tmp/data", kind: "text", text: JSON_TEXT, ...over });
test("a JSON file reads formatted first, every value as stored; Source shows the file as it is", async () => {
  serve(() => Response.json(jsonFile()));
  const host = await render({ path: "/tmp/data/known.json" });
  expect(button(host, "Formatted")!.getAttribute("aria-pressed")).toBe("true");
  expect(text(host, "file-text")).toBe(JSON_FORMATTED);
  expect(text(host, "file-line-numbers")).toBe(Array.from({ length: 14 }, (_, i) => i + 1).join("\n"));
  await press(button(host, "Source"));
  expect(text(host, "file-text")).toBe(JSON_TEXT.trimEnd());
  expect(text(host, "file-line-numbers")).toBe("1");
  expect(host.querySelector('[data-slot="file-text"] [data-token]') === null).toBe(true);
});

test("a large text: the first part, then the end on asking, then the start again; a line in neither shows the part around it", async () => {
  const reads = serve((url) => {
    const part = url.searchParams.get("part");
    const line = url.searchParams.get("line");
    const base = { path: "/tmp/big.log", name: "big.log", folder: "/tmp", kind: "text" as const, size: 50_646_221 };
    if (part === "end") return Response.json(dto({ ...base, text: "line 4999998\nline 4999999\n", part: "end", firstLine: 4_999_998 }));
    if (line) return Response.json(dto({ ...base, text: "line 500000\n", part: "around", firstLine: 500_000 }));
    return Response.json(dto({ ...base, text: "line 1\n", part: "start", firstLine: 1 }));
  });
  const host = await render({ path: "/tmp/big.log" });
  expect(text(host, "file-part")).toBe("Showing the first 2 MB of 48.3 MBShow the end");
  await press(button(host, "Show the end"));
  await settleUntil(() => text(host, "file-part")?.startsWith("Showing the last") ?? false, "the end");
  expect(text(host, "file-part")).toBe("Showing the last 2 MB of 48.3 MBShow the start");
  expect(text(host, "file-line-numbers")).toBe("4999998\n4999999");
  await press(button(host, "Show the start"));
  await settleUntil(() => text(host, "file-part")?.startsWith("Showing the first") ?? false, "the start");
  expect(reads.map((u) => u.searchParams.get("part"))).toStrictEqual([null, "end", "start"]);
  runCleanups();
  serve((url) => {
    const base = { path: "/tmp/big.log", name: "big.log", folder: "/tmp", kind: "text" as const, size: 50_646_221 };
    return Response.json(url.searchParams.get("line") === "500000" ? dto({ ...base, text: "line 500000\n", part: "around", firstLine: 500_000 }) : dto(base));
  });
  const around = await render({ path: "/tmp/big.log", line: 500_000 });
  expect(text(around, "file-part")).toBe("Showing 2 MB around line 500,000 of 48.3 MBShow the startShow the end");
  expect(around.querySelector<HTMLElement>('[data-slot="file-highlight"]')!.style.top).toBe("8px");
});

test("HTML previews in a sandbox with no same origin; a PDF offers the browser; anything else says it can't be shown", async () => {
  serve(() => Response.json(dto({ path: "/tmp/page.html", name: "page.html", folder: "/tmp", kind: "html", text: "<h1>Hi</h1>" })));
  const html = await render({ path: "/tmp/page.html" });
  const frame = html.querySelector<HTMLIFrameElement>('[data-slot="file-html"]')!;
  expect(frame.getAttribute("sandbox")!.split(" ")).not.toContain("allow-same-origin");
  expect(frame.getAttribute("srcdoc")).toContain("<h1>Hi</h1>");
  expect(frame.getAttribute("srcdoc")).toContain("default-src 'none'");
  runCleanups();
  serve(() => Response.json(dto({ path: "/tmp/spec.pdf", name: "spec.pdf", folder: "/tmp", kind: "pdf", text: undefined, size: 2048 })));
  const pdf = await render({ path: "/tmp/spec.pdf" });
  const open = [...pdf.querySelectorAll("a")].find((a) => a.textContent === "Open in browser")!;
  expect([new URL(open.href).pathname, open.target]).toEqual(["/api/files/raw", "_blank"]);
  runCleanups();
  serve(() => Response.json(dto({ path: "/tmp/tool", name: "tool", folder: "/tmp", kind: "other", text: undefined, size: 512 })));
  const other = await render({ path: "/tmp/tool" });
  expect(other.textContent).toContain("This kind of file can't be shown here.");
  expect(other.textContent).toContain("512 B");
});

// An HTML preview in a tab kept while another shows may be put at its top by
// the browser: it says where it is, and goes back there when its tab shows.
test("an HTML preview reports its place, and comes back to it when its tab shows again", async () => {
  serve(() => Response.json(dto({ path: "/tmp/page.html", name: "page.html", folder: "/tmp", kind: "html", text: "<h1>Hi</h1>" })));
  const view = (shown: boolean) => <MemoryRouter><FileView target={{ path: "/tmp/page.html" }} presentation="panel" shown={shown} /></MemoryRouter>;
  const mounted = await mountAsync(view(true));
  await settleUntil(() => mounted.host.querySelector('[data-slot="file-html"]') !== null, "the preview");
  const frame = mounted.host.querySelector<HTMLIFrameElement>('[data-slot="file-html"]')!;
  // The preview's own few lines: its place, and a place to go to; none of a canvas's runtime.
  expect(frame.getAttribute("srcdoc")).toContain("mandate.preview.scroll");
  expect(frame.getAttribute("srcdoc")).not.toContain("mandate.canvas");
  const posted: unknown[] = [];
  (frame.contentWindow as Window).postMessage = ((message: unknown) => { posted.push(message); }) as Window["postMessage"];
  const report = (y: number) => act(async () => {
    window.dispatchEvent(new window.MessageEvent("message", { data: { type: "mandate.preview.scroll", y }, source: frame.contentWindow as Window }));
  });
  const scrollsTo = () => posted.filter((m) => (m as { type?: string }).type === "mandate.preview.scrollTo").map((m) => (m as { y: number }).y);
  await report(1500);
  mounted.rerender(view(false));
  await report(0);
  expect(scrollsTo()).toStrictEqual([]);
  mounted.rerender(view(true));
  await settleUntil(() => scrollsTo().length > 0, "the preview sent back");
  expect([mounted.host.querySelector('[data-slot="file-html"]') === frame, scrollsTo()]).toStrictEqual([true, [1500]]);
});

test("each refusal in its words; a failure to reach the server says so with what went wrong", async () => {
  const cases: Array<[string, number, string[]]> = [
    ["missing", 404, ["File not found", "It may have been moved or deleted."]],
    ["outside", 403, ["This file is outside the folders Mandate shows.", "Project folders, their worktrees, Mandate's resources and temporary folders can be opened."]],
    ["folder", 409, ["This is a folder.", "Only files can be opened here."]]
  ];
  for (const [code, status, words] of cases) {
    serve(() => Response.json({ error: "x", code }, { status }));
    const host = await render({ path: "/tmp/x" });
    for (const w of words) expect([code, host.textContent?.includes(w)]).toEqual([code, true]);
    runCleanups();
  }
  mockFetch(() => { throw new TypeError("Failed to fetch"); });
  const host = await render({ path: "/tmp/x" });
  expect(host.textContent).toContain("Couldn't open the file.");
  expect(host.textContent).toContain("Failed to fetch");
});

test("a Markdown file in a folder whose name has # or ? still finds its pictures and links", async () => {
  serve(() => Response.json(dto({ path: "/tmp/C#/what?/docs/report.md", folder: "/tmp/C#/what?/docs", text: "![shot](shot.png) [plan](plan.md#L4)\n" })));
  const host = await render({ path: "/tmp/C#/what?/docs/report.md" });
  const img = host.querySelector<HTMLImageElement>('[data-slot="markdown"] img')!;
  expect(new URL(img.getAttribute("src")!, "http://mandate.test").searchParams.get("path")).toBe("/tmp/C#/what?/docs/shot.png");
  const link = host.querySelector('[data-slot="markdown"] a[data-file-link]')!;
  expect(link.getAttribute("data-file-link")).toBe("/tmp/C#/what?/docs/plan.md");
  expect(link.getAttribute("href")).toContain("line=4");
});

test("a transient network error offers Retry and loads the file on the next attempt", async () => {
  let attempts = 0;
  serve(() => {
    attempts += 1;
    if (attempts === 1) return new Response("upstream error", { status: 502 });
    return Response.json(dto({ path: "/tmp/retry.md", name: "retry.md", folder: "/tmp", text: "# Loaded\n" }));
  });
  const host = await render({ path: "/tmp/retry.md" });
  expect(host.textContent).toContain("Couldn't open the file.");
  const retryBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Retry")!;
  expect(retryBtn !== undefined).toBe(true);
  await act(async () => { retryBtn.click(); });
  await settleUntil(() => host.querySelector('[data-slot="markdown"]') !== null, "retried file loaded");
  expect(attempts).toBe(2);
  expect(host.textContent).toContain("Loaded");
});
