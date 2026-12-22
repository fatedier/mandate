import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareSite, readSite, restoreSite } from "../src/server/modules/page/page-site.js";
import { AGENT_PAGE_LIMITS } from "../src/shared/api/agent-page.js";
import { CANVAS_PAGE_MAX_BYTES } from "../src/shared/canvas-page.js";
import { onCleanup } from "./helpers/cleanup.js";

// The page is page/site/: every file in it is the page, published together;
// the rest of page/ (sources.json, the scripts its sources run) is not.

function pageDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "md-page-site-"));
  onCleanup(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(root: string, name: string, body: string | Uint8Array): void {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

test("a site/ that is itself a link is no page, and is never put back: what it points at stays as it is", () => {
  const dir = pageDir();
  const elsewhere = path.join(dir, "reports");
  put(elsewhere, "index.html", "<h1>A report</h1>");
  put(elsewhere, "notes.md", "keep me");
  fs.symlinkSync(elsewhere, path.join(dir, "site"));
  expect(readSite(path.join(dir, "site"))).toBeNull();
  expect(() => restoreSite(path.join(dir, "site"), [])).toThrow();
  expect(fs.readdirSync(elsewhere).sort()).toEqual(["index.html", "notes.md"]);
  // Nor is one made in its place at start, even when it points nowhere.
  fs.rmSync(path.join(dir, "site"));
  fs.symlinkSync(path.join(dir, "gone"), path.join(dir, "site"));
  put(dir, "index.html", "<h1>Old</h1>");
  prepareSite(dir);
  expect(fs.lstatSync(path.join(dir, "site")).isSymbolicLink()).toBe(true);
  expect(fs.existsSync(path.join(dir, "index.html"))).toBe(true);
});

test("a site with no index.html, too many files or too many bytes is refused, with why", () => {
  const site = path.join(pageDir(), "site");
  put(site, "mr.html", "<h1>MRs</h1>");
  expect(readSite(site)).toMatchObject({ refused: "site/ has no index.html" });
  // index.html in a folder is not the first page.
  put(site, "sub/index.html", "<h1>Sub</h1>");
  expect(readSite(site)).toMatchObject({ refused: "site/ has no index.html" });
  put(site, "index.html", "<h1>Today</h1>");
  // Three files so far: the limit, then one over.
  for (let i = 0; i < AGENT_PAGE_LIMITS.siteFiles - 3; i += 1) put(site, `img/${i}.png`, "x");
  expect(readSite(site) && "files" in readSite(site)!).toBe(true);
  put(site, "one-more.css", "x");
  expect(readSite(site)).toMatchObject({ refused: `site/ holds ${AGENT_PAGE_LIMITS.siteFiles + 1} files, over the limit of 200` });
  fs.rmSync(path.join(site, "img"), { recursive: true });
  // The bytes of every file together.
  put(site, "big.png", new Uint8Array(CANVAS_PAGE_MAX_BYTES - 1000));
  expect(readSite(site) && "files" in readSite(site)!).toBe(true);
  put(site, "more.png", new Uint8Array(2000));
  expect(readSite(site)).toMatchObject({ refused: "site/ is 16.0 MB, over the 16 MB limit" });
});
