import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { DEFAULT_CONFIG, emptyResolvedProvider } from "../src/server/config/defaults.js";
import type { Config, ResolvedProviderConfig } from "../src/server/config.js";
import { buildSetupStatus } from "../src/server/modules/setup/setup-status.js";
import { probeAcpProvider } from "../src/server/modules/acp/acp-protocol.js";
import { createSystemExternalOpener } from "../src/server/platform/os/external-opener.js";
import { shouldResumePartialSetup } from "../src/client/routes/projects/setup/session-storage.js";

test("setup status requires Codex OAuth for codex providers", () => {
  const config = cloneConfig();
  config.models.providers.codex = {
    type: "codex",
    baseURL: "https://chatgpt.com/backend-api/codex",
    apiKey: "",
    serviceTier: "",
    models: []
  };
  config.models.default.model = "codex/gpt-5.5";
  config.agent.manager = resolved("codex", "codex", "gpt-5.5", "");
  config.agent.worker = resolved("codex", "codex", "gpt-5.5", "");

  expect(
    buildSetupStatus({
      config,
      projectCount: 1,
      tmuxAvailable: true,
      codexAuthenticated: () => false
    }).models.ready
  ).toBe(false);

  expect(
    buildSetupStatus({
      config,
      projectCount: 1,
      tmuxAvailable: true,
      codexAuthenticated: (providerName) => providerName === "codex"
    }).models.ready
  ).toBe(true);
});

test("setup status checks explicit personal route readiness and exposes acpClis", () => {
  const config = cloneConfig();
  config.models.providers.openai = {
    type: "openai",
    baseURL: "https://api.openai.com/v1",
    apiKey: "sk-test",
    models: []
  };
  config.models.default.model = "openai/gpt-5";
  config.agent.manager = resolved("openai", "openai", "gpt-5", "sk-test");
  config.agent.worker = resolved("openai", "openai", "gpt-5", "sk-test");
  // Broken explicit personal route override must keep models.ready false.
  config.agent.personal = resolved("missing-provider", "openai", "gpt-5", "");

  const broken = buildSetupStatus({
    config,
    configFileExists: true,
    projectCount: 1,
    tmuxAvailable: true,
    acpClis: { codex: true, agy: false, grok: true, droid: false }
  });
  expect(broken.models.ready).toBe(false);
  expect(broken.acpClis).toEqual({ codex: true, agy: false, grok: true, droid: false });

  // Partial setup still resumes when no provider exists yet, even if configFileExists is true.
  const noProviders = buildSetupStatus({
    config: cloneConfig(),
    configFileExists: true,
    projectCount: 1,
    tmuxAvailable: true
  });
  expect(noProviders.firstRun).toBe(false);
  expect(shouldResumePartialSetup(noProviders, true)).toBe(true);
});

test("probeAcpProvider fails fast on missing binary without writing agy settings or waiting for timeout", async () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-acp-missing-"));
  try {
    const started = Date.now();
    await expect(
      probeAcpProvider(
        { preset: "agy", command: "definitely-missing-agy-binary-xyz", args: ["acp"], appDataDir: "mandate-acp" },
        { homeDir: fakeHome, timeoutMs: 25_000 }
      )
    ).rejects.toThrow(/ENOENT|not found/i);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(fs.existsSync(path.join(fakeHome, ".gemini", "mandate-acp", "settings.json"))).toBe(false);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }

  // Also verify injected spawner emitting ENOENT rejects immediately instead of hanging.
  const spawnStart = Date.now();
  await expect(
    probeAcpProvider(
      { preset: "custom", command: "missing-cli", args: [] },
      {
        timeoutMs: 25_000,
        spawner: () => {
          const proc = Object.assign(new EventEmitter(), {
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            kill: () => true
          });
          queueMicrotask(() => {
            const err = Object.assign(new Error("spawn missing-cli ENOENT"), { code: "ENOENT" });
            proc.emit("error", err);
          });
          return proc as unknown as ChildProcess;
        }
      }
    )
  ).rejects.toThrow(/not found on PATH \(ENOENT\)/i);
  expect(Date.now() - spawnStart).toBeLessThan(2_000);
});

test("createSystemExternalOpener returns false on headless Linux, missing opener, or immediate non-zero exit", async () => {
  const headless = createSystemExternalOpener({
    platform: "linux",
    env: {},
    which: () => "/usr/bin/xdg-open"
  });
  expect(await headless.openUrl("https://auth.openai.com/x")).toBe(false);

  const missingBin = createSystemExternalOpener({
    platform: "darwin",
    env: {},
    which: () => null
  });
  expect(await missingBin.openUrl("https://auth.openai.com/x")).toBe(false);

  const immediateFail = createSystemExternalOpener({
    platform: "linux",
    env: { DISPLAY: ":0" },
    which: () => "/usr/bin/xdg-open",
    waitMs: 50,
    spawnProc: () => {
      const proc = Object.assign(new EventEmitter(), { unref: () => {} });
      queueMicrotask(() => proc.emit("exit", 3, null));
      return proc as unknown as ChildProcess;
    }
  });
  expect(await immediateFail.openUrl("https://auth.openai.com/x")).toBe(false);

  let unrefCalled = false;
  const okOpener = createSystemExternalOpener({
    platform: "darwin",
    env: {},
    which: () => "/usr/bin/open",
    waitMs: 20,
    spawnProc: () => {
      const proc = Object.assign(new EventEmitter(), { unref: () => { unrefCalled = true; } });
      return proc as unknown as ChildProcess;
    }
  });
  expect(await okOpener.openUrl("https://auth.openai.com/x")).toBe(true);
  expect(unrefCalled).toBe(true);
});

function cloneConfig(): Config {
  return structuredClone(DEFAULT_CONFIG);
}

function resolved(
  providerName: string,
  providerType: string,
  model: string,
  apiKey: string
): ResolvedProviderConfig {
  return {
    ...emptyResolvedProvider(),
    providerName,
    provider: providerType,
    providerType,
    model,
    modelRef: `${providerName}/${model}`,
    apiKey
  };
}
