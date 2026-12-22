import { expect, test } from "bun:test";
import { parseSkillFrontmatter, type SkillScope } from "../src/server/modules/skills/skill-frontmatter.js";

/** A SKILL.md whose frontmatter holds these lines, and a one-line body. */
function skillSource(...frontmatter: string[]): string {
  return ["---", ...frontmatter, "---", "", "body"].join("\n");
}

// Frontmatter that is refused, and what the error names.
const refused: { name: string; frontmatter: string[]; error: RegExp }[] = [
  {
    name: "parseSkillFrontmatter: missing name returns error",
    frontmatter: ["description: foo"],
    error: /name/
  },
  {
    name: "parseSkillFrontmatter: missing description returns error",
    frontmatter: ["name: foo"],
    error: /description/
  },
  {
    name: "parseSkillFrontmatter: invalid scope value returns error",
    frontmatter: ["name: foo", "description: bar", "scope: [admin]"],
    error: /scope/
  },
  {
    name: "parseSkillFrontmatter: malformed YAML returns error",
    frontmatter: ["name: foo", "  bad: indent", "description"],
    error: /failed to parse frontmatter/
  }
];

test.each(refused)("$name", ({ frontmatter, error }) => {
  const result = parseSkillFrontmatter(skillSource(...frontmatter));
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toMatch(error);
});

// A scope that is written is read as written, a single string as a
// one-item array.
const scopes: { name: string; scope: string; expected: SkillScope[] }[] = [
  {
    name: "parseSkillFrontmatter: scope personal is the personal agent's, and only its",
    scope: "[personal]",
    expected: ["personal"]
  },
  {
    name: "parseSkillFrontmatter: scope as a single string is normalised to an array",
    scope: "manager",
    expected: ["manager"]
  },
];

test.each(scopes)("$name", ({ scope, expected }) => {
  const result = parseSkillFrontmatter(skillSource("name: foo", "description: bar", `scope: ${scope}`));
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.value.scope).toEqual(expected);
});
