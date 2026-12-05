import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { buildManagerSystemPrompt } from "../src/server/modules/agent/system-prompt.js";

// How each layer is told about the secrets the user keeps for agents:
// exact wording across prompts (whitespace collapsed).

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const read = (path: string) => flat(readFileSync(path, "utf8"));
const manager = flat(buildManagerSystemPrompt());
const dutyManager = flat(buildManagerSystemPrompt({ duty: true }));
const worker = read("src/server/modules/agent/prompts/worker.md");
const personal = read("src/server/modules/personal/prompts/personal.md");

const MANAGER_TOOL = "- Secrets: `secrets` — the keys and tokens the user keeps for agents: `list` them, `ask` the user for one, or `withdraw` an open request you no longer need.";
const PERSONAL_TOOL = "- Secrets: `secrets` — the keys and tokens the user keeps for agents: `list` them, `ask` the user for one, or `withdraw` an open request (yours or another thread's).";
const MANAGER_RULE = "When work needs a key, token or password, look for it with `secrets` (`list`); when it is not there, ask the user for it with `secrets` (`ask`). Never ask them to paste one into the conversation. If they paste one anyway, keep no copy of it yourself and ask for it with `secrets` instead. If an open secret request is no longer needed, withdraw it with `secrets` (`withdraw`).";
const PERSONAL_RULE = "When work needs a key, token or password, look for it with `secrets` (`list`); when it is not there, ask the user for it with `secrets` (`ask`). Never ask them to paste one into the conversation. If they paste one anyway, keep no copy of it yourself and ask for it with `secrets` instead. When an open secret request (here or in another thread) is no longer needed, withdraw it with `secrets` (`withdraw`).";
const DUTY_TOOL = "- Secrets: `secrets` — the keys and tokens the user keeps for agents: `list` them.";
const DUTY_RULE = "- When work needs a key, token or password, look for it with `secrets` (`list`); when it is not there, name it and what it is for in your report. Never ask for the value itself or keep a copy of one.";
const WORKER_TOOL = "- Secrets: `secrets` — `list` the keys and tokens the user keeps for agents.";

test("the manager and the personal agent list secrets, ask the user for one, and withdraw open requests through the tool", () => {
  expect(manager).toContain(flat(MANAGER_TOOL));
  expect(manager).toContain(flat(MANAGER_RULE));
  expect(manager).not.toContain(flat(WORKER_TOOL));
  expect(personal).toContain(flat(PERSONAL_TOOL));
  expect(personal).toContain(flat(PERSONAL_RULE));
  expect(personal).not.toContain(flat(WORKER_TOOL));
});

test("a duty manager only lists secrets and names missing ones in its report", () => {
  expect(dutyManager).toContain(flat(DUTY_TOOL));
  expect(dutyManager).toContain(flat(DUTY_RULE));
  expect(dutyManager).not.toContain(flat(MANAGER_TOOL));
  expect(dutyManager).not.toContain("with `secrets` (`ask`)");
  expect(dutyManager).not.toContain("with `secrets` (`withdraw`)");
});

test("a worker only lists secrets: asking is its manager's", () => {
  expect(worker).toContain(flat(WORKER_TOOL));
  expect(worker).not.toContain(flat(MANAGER_TOOL));
  expect(worker).not.toContain("with `secrets` (`ask`)");
  expect(worker).not.toContain("with `secrets` (`withdraw`)");
});
