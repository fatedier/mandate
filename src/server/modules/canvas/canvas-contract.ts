import * as fs from "node:fs";
import contractPath from "./canvas-page-contract.md" with { type: "file" };

let cached: string | null = null;

/** What the viewer does with a canvas page, and what it refuses. It ends
 *  the canvas-artifact and canvas-design skills as an agent loads them. */
export function canvasPageContract(): string {
  cached ??= fs.readFileSync(contractPath, "utf8").trim();
  return cached;
}

/** The canvas tool's description: an opening, then one line per
 *  action. A worker's create names the plan step; another agent's, a project. */
export function canvasDescription(workerScope: boolean): string {
  return [
    "Create, publish, read, or trim canvases (`report` = designed HTML page; `design` = UI artboards). Write files into `sourcePath` with file tools; this tool takes no HTML. Load `canvas-artifact` before writing a report or `canvas-design` before a design.",
    workerScope
      ? "- `create`: `title` + optional `kind` (`\"design\"`, default `\"report\"`; project applied automatically). Returns `canvasId`/`sourcePath`. Put `canvasId` in the plan step note to link it."
      : "- `create`: `title`, optional `kind` (`\"design\"`, default `\"report\"`), optional `projectId` (omit for a global canvas). Returns `canvasId`/`sourcePath`.",
    "- `publish`: render `canvasId` from disk (<=16 MB) and return page warnings to fix and republish.",
    "- `read`: metadata + `sourcePath` for `canvasId` (read HTML with file tools).",
    "- `outline` / `remove_section`: inspect a report's top-level blocks or remove one (`index` + `expectLabel` from `outline`), then `publish` once.",
    "Editable by the creating thread, a worker's own thread for its canvases, or any manager thread (personal and side-chat scopes can read/outline all canvases but edit only their own)."
  ].join("\n");
}
