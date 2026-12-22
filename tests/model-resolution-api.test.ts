import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/server/config.js";
import { clearKiloModelApis, replaceKiloModelApis } from "../src/server/config/kilo-model-apis.js";
import { resolveModelSelection } from "../src/server/config/model-resolution.js";
import { agentProviderConfigFromResolved } from "../src/server/runtime/agent-provider-config.js";
import { createAgentProvider } from "../src/server/modules/agent/llm-provider.js";
import { tempDir } from "./helpers/temp.js";

// Every resolved model knows the API it speaks: a Kilo model the one Kilo
// tags it with (Chat when untagged), a custom gateway's model its protocol,
// the other types their one API.

afterEach(() => clearKiloModelApis());

function config() {
  const dir = tempDir("md-model-api-");
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
    models: {
      providers: {
        kilo: { type: "kilo", apiKey: "k-test", organizationId: "org-test", models: [{ id: "vendor/claude-x" }, { id: "vendor/gpt-x" }, { id: "vendor/other-x" }] },
        gw: { type: "custom", baseURL: "https://gw.example/v1", apiKey: "sk-test", models: [{ id: "m-default" }, { id: "m-chat", protocol: "chat" }, { id: "m-messages", protocol: "messages" }] },
        oai: { type: "openai", apiKey: "sk-test", models: [{ id: "gpt-x" }] },
        goo: { type: "google", apiKey: "g-test", models: [{ id: "gemini-x" }] }
      }
    }
  }));
  return loadConfig(dir);
}

const resolve = (cfg: ReturnType<typeof config>, model: string) => resolveModelSelection(cfg, { model, reasoningEffort: "medium" });

test("the agent provider config carries the API and the Kilo organisation", () => {
  replaceKiloModelApis("kilo", new Map([["vendor/claude-x", "messages"]]));
  const cfg = config();
  const agent = agentProviderConfigFromResolved(resolve(cfg, "kilo/vendor/claude-x"));
  expect(agent.api).toBe("messages");
  expect(agent.organizationId).toBe("org-test");
  expect(agentProviderConfigFromResolved(resolve(cfg, "gw/m-chat")).api).toBe("chat");
  expect(createAgentProvider(agentProviderConfigFromResolved(resolve(cfg, "gw/m-chat"))).meta.api).toBe("chat");
});
