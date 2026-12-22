import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { sourceFiles } from "../helpers/source-files.js";

const ROOT = process.cwd();
const DIRS = ["src/client/routes/activity", "src/client/routes/duty", "src/client/routes/memory", "src/client/routes/settings", "src/client/routes/terminal", "src/client/routes/window/chat", "src/client/shell", "src/client/components", "src/client/routes/window/plan", "src/client/routes/canvas"];
const FILES = ["src/client/routes/window/TmuxLayoutBoard.tsx", "src/client/routes/window/LayoutPane.tsx", "src/client/routes/window/PaneCardShell.tsx", "src/client/routes/window/PaneDetail.tsx", "src/client/routes/window/changes/ChangesTab.tsx", "src/client/routes/terminals/WindowDetailPage.tsx"];
// `tracking-*`: the type ramp carries its own tracking (label-micro for an
// eyebrow); a hand-set token is a second opinion on it.
const BANNED = /\bbg-card\b|\bshadow-card\b|\bbg-accent\b|\bbg-primary\/10\b|\btracking-(wider|wide|tight|tighter|\[)/;

test("the old surface classes are gone from these pages", () => {
  const files = [...DIRS.flatMap((d) => sourceFiles(path.join(ROOT, d), /\.tsx?$/)), ...FILES.map((f) => path.join(ROOT, f))];
  const offenders: string[] = [];
  for (const f of files) {
    const rel = path.relative(ROOT, f);
    const src = readFileSync(f, "utf8");
    src.split("\n").forEach((line, i) => { if (BANNED.test(line)) offenders.push(`${rel}:${i + 1}: ${line.trim().slice(0, 100)}`); });
  }
  expect(offenders).toStrictEqual([]);
});
