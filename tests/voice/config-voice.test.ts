import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadConfig } from "../../src/server/config.js";
import {
  DEFAULT_QWEN_VOICE_MODEL,
  DEFAULT_QWEN_VOICE_PRESET,
  resolveQwenLiveWsUrl
} from "../../src/shared/settings.js";
import { voiceConfigured } from "../../src/server/modules/voice/voice-configured.js";
import { tempDir } from "../helpers/temp.js";
/** loadConfig over a fresh data dir holding `config` as config.json (none
 *  when omitted). */
function load(config?: unknown) {
  const dir = tempDir("md-voice-cfg-");
  if (config !== undefined) fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(config));
  return loadConfig(dir);
}

test("loadConfig: voice preserves per-provider OpenAI and Qwen profiles and projects active provider", () => {
  const cfg = load({
    voice: {
      provider: "qwen",
      language: "Simplified Chinese",
      profiles: {
        openai: {
          apiKey: "sk-oai",
          model: "gpt-live-1.1",
          voice: "cedar",
          endpoint: "openai"
        },
        qwen: {
          region: "cn-beijing",
          workspaceId: "ws-example",
          apiKey: "sk-dash",
          model: DEFAULT_QWEN_VOICE_MODEL,
          voice: DEFAULT_QWEN_VOICE_PRESET,
          delegationMode: "responses",
          delegationModel: "qwen3.8-flash",
          delegationWebSearch: true
        }
      }
    }
  });
  expect(cfg.voice.provider).toBe("qwen");
  expect(cfg.voice.providerType).toBe("qwen");
  expect(cfg.voice.apiKey).toBe("sk-dash");
  expect(cfg.voice.workspaceId).toBe("ws-example");
  expect(cfg.voice.model).toBe(DEFAULT_QWEN_VOICE_MODEL);
  expect(cfg.voice.voice).toBe(DEFAULT_QWEN_VOICE_PRESET);
  expect(cfg.voice.delegationMode).toBe("responses");
  expect(cfg.voice.delegationModel).toBe("qwen3.8-flash");
  expect(cfg.voice.delegationWebSearch).toBe(true);
  // Inactive OpenAI profile stays intact.
  expect(cfg.voice.profiles.openai.apiKey).toBe("sk-oai");
  expect(cfg.voice.profiles.openai.model).toBe("gpt-live-1.1");
  expect(cfg.voice.profiles.openai.voice).toBe("cedar");
  expect(voiceConfigured(cfg.voice)).toBe(true);

  // Qwen without workspaceId (and not custom URL) is not configured.
  const incompleteQwen = load({
    voice: {
      provider: "qwen",
      profiles: { qwen: { region: "cn-beijing", workspaceId: "", apiKey: "sk-dash" } }
    }
  });
  expect(voiceConfigured(incompleteQwen.voice)).toBe(false);

  // URL resolution handles Beijing, Singapore, and Custom URL (auto-appending model query param).
  expect(resolveQwenLiveWsUrl({ region: "cn-beijing", workspaceId: "ws-abc" })).toBe(
    "wss://ws-abc.cn-beijing.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-3.1-live"
  );
  expect(resolveQwenLiveWsUrl({ region: "ap-southeast-1", workspaceId: "ws-sg" })).toBe(
    "wss://ws-sg.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-3.1-live"
  );
  expect(resolveQwenLiveWsUrl({ region: "custom", baseURL: "wss://gw.example.com/api-ws/v1/live" })).toBe(
    "wss://gw.example.com/api-ws/v1/live?model=qwen-audio-3.1-live"
  );
});
