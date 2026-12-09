import type { AgentScope } from "../agent/agent-store.js";
import type { SkillScope } from "./skill-frontmatter.js";
import type { SkillRegistry } from "./skill-registry.js";
import { buildSkillTool } from "./skill-tool.js";
import { toolPack, type ToolPack } from "../../runtime/tool-packs.js";
import type { ToolDefinition } from "../agent/tool-registry.js";

/** The unified `skill` tool for one scope (worker read-only, manager/personal full). */
export function buildSkillTools(registry: SkillRegistry, scope: SkillScope): ToolDefinition[] {
  return [buildSkillTool(registry, scope) as ToolDefinition];
}

export function buildSkillToolPacks(input: {
  scope: AgentScope;
  skillRegistry: SkillRegistry;
}): ToolPack[] {
  // Built for managers and workers. The personal agent swaps in its own `skill`
  // tool, which reads the personal scope's skills (agent-scopes).
  const skillScope: SkillScope = input.scope === "worker" ? "worker" : "manager";
  return [toolPack("skills.core", [input.scope], buildSkillTools(input.skillRegistry, skillScope))];
}
