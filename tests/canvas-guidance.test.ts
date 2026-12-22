import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { canvasDescription, canvasPageContract } from "../src/server/modules/canvas/canvas-contract.js";
import { ACP_PRESET_INLINE_MAX_BYTES } from "../src/server/modules/agent/tool-output-spool.js";
import { buildSkillTool } from "../src/server/modules/skills/skill-tool.js";
import type { ToolContext } from "../src/server/modules/agent/tool-registry.js";
import { bootstrapSkills } from "../src/server/runtime/skills-bootstrap.js";
import { CANVAS_FONT_SOURCES, CANVAS_SCRIPT_SOURCES, CANVAS_STYLE_SOURCES } from "../src/shared/canvas-page.js";
import { stub } from "./helpers/typed.js";

const root = process.cwd();
test("the page contract comes with both canvas skills, not in the canvas tool's description", async () => {
  const contract = canvasPageContract();
  for (const host of [...CANVAS_SCRIPT_SOURCES, ...CANVAS_STYLE_SOURCES, ...CANVAS_FONT_SOURCES]) {
    expect(contract).toContain(host);
  }
  for (const rule of [
    ':root:not([data-theme="light"])',
    ':root[data-theme="dark"]',
    "color-scheme: dark",
    '<meta name="viewport" content="width=1280">',
    "600 to 2560",
    "16MB",
    "first 8KB",
    "`canvas` `outline` + `remove_section`",
    "Read in 1–2 min",
    "closed `<details>`",
    "rewrite as things stand",
    "a Web Worker starts only from a `blob:` URL",
    "NOT fonts or ES modules",
    "browser merges tags into the skeleton",
    "thin scrollbars",
    "`img{max-width:100%;object-fit:contain}`",
    "`navigator.clipboard` may be absent",
    "the PDF may come up blank and the HTML page will not run its scripts"
  ]) {
    expect(contract).toContain(rule);
  }
  expect(contract.startsWith("## The page contract\n\n")).toBe(true);

  // Loaded as the app loads skills, each canvas skill ends with the contract,
  // every built-in skill fits inline under agy's MCP byte cap without spooling,
  // and split reference files resolve on demand.
  const userSkills = fs.mkdtempSync(path.join(os.tmpdir(), "md-canvas-skills-"));
  try {
    const { registry } = await bootstrapSkills({
      builtinSkillsDir: path.join(root, "src/server/modules/skills/builtins"),
      userSkillsDir: userSkills,
      extraSkillsDirs: []
    });
    const agyInlineLimit = ACP_PRESET_INLINE_MAX_BYTES.agy;
    for (const scope of ["worker", "manager", "personal"] as const) {
      const skillTool = buildSkillTool(registry, scope);
      const report = String(await skillTool.handler({ action: "read", name: "canvas-artifact" }, stub<ToolContext>()));
      const design = String(await skillTool.handler({ action: "read", name: "canvas-design" }, stub<ToolContext>()));
      expect(report).toContain("# Designing a report");
      expect(design).toContain("# Design canvases");
      for (const loaded of [report, design]) {
        expect(loaded).toContain(`${contract}\n</system-reminder>`);
        expect(Buffer.byteLength(loaded, "utf8")).toBeLessThanOrEqual(agyInlineLimit);
      }

      const reportCraft = String(
        await skillTool.handler({ action: "read", name: "canvas-artifact", path: "craft.md" }, stub<ToolContext>())
      );
      expect(reportCraft).toContain("# Designing a report — craft details");
      expect(Buffer.byteLength(reportCraft, "utf8")).toBeLessThanOrEqual(agyInlineLimit);

      const designFormat = String(
        await skillTool.handler({ action: "read", name: "canvas-design", path: "format.md" }, stub<ToolContext>())
      );
      expect(designFormat).toContain("# Design canvas file format & starter artboard");
      expect(Buffer.byteLength(designFormat, "utf8")).toBeLessThanOrEqual(agyInlineLimit);
    }

    for (const skill of registry.listAll()) {
      const visibleScope = skill.scope[0] ?? "personal";
      const skillTool = buildSkillTool(registry, visibleScope);
      const loaded = String(await skillTool.handler({ action: "read", name: skill.name }, stub<ToolContext>()));
      expect(Buffer.byteLength(loaded, "utf8")).toBeLessThanOrEqual(agyInlineLimit);
    }
  } finally {
    fs.rmSync(userSkills, { recursive: true, force: true });
  }

  for (const description of [canvasDescription(true), canvasDescription(false)]) {
    expect(description).toContain("Load `canvas-artifact` before writing a report or `canvas-design` before a design.");
    for (const part of ["**What you write**", "**What loads**", "**Inside the frame**", "**Light and dark**", "cdnjs.cloudflare.com"]) {
      expect(description).not.toContain(part);
    }
  }
  expect(canvasDescription(true)).toContain("plan step note");
  expect(canvasDescription(false)).toContain("optional `projectId`");
});
