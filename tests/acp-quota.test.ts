import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { MandateStore } from "../src/server/app/store.js";
import { loadConfig } from "../src/server/config/load-config.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { fetchAgyQuota, parseAgyUsageJson, type AgyQuotaSpawner } from "../src/server/modules/acp/acp-quota.js";
import { SettingsService } from "../src/server/modules/settings/settings-service.js";
import { createAgentModelRouter } from "../src/server/runtime/agent-model-router.js";
import { createAgentRuntimeLlmRecorders } from "../src/server/runtime/agent-llm-recorders.js";
import { createAgentRuntimeProviders } from "../src/server/runtime/agent-providers.js";
import { createThreadModels } from "../src/server/runtime/thread-models.js";

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMemoryConfigStore(initial: Record<string, unknown>) {
  let data = structuredClone(initial);
  return {
    read: () => structuredClone(data),
    write: (next: Record<string, unknown>) => {
      data = structuredClone(next);
    }
  };
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const SAMPLE_AGY_JSON = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.6954,
              reset_time: "2026-12-08T06:12:44Z"
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.7103,
              reset_time: "2026-12-02T13:09:22Z"
            }
          ]
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.5,
              reset_time: "2026-12-08T03:21:27Z"
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z"
            }
          ]
        }
      ]
    }
  }
});

describe("ACP agy quota parser, CLI runner, caching, and ThreadModels flag", () => {
  test("parseAgyUsageJson extracts only Gemini Models, sorts 5h before weekly, and drops epoch resets", () => {
    const parsed = parseAgyUsageJson(`Fetching usage...\n${SAMPLE_AGY_JSON}\n`);
    expect(parsed.groupName).toBe("Gemini Models");
    expect(parsed.buckets.map((b) => [b.id, b.window, b.remainingPercent])).toEqual([
      ["gemini-5h", "5h", 71],
      ["gemini-weekly", "weekly", 70]
    ]);
    expect(parsed.buckets[0]?.resetAt).toBe("2026-12-02T13:09:22.000Z");

    const epochOnly = parseAgyUsageJson(
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  {
                    id: "gemini-5h",
                    name: "Five Hour Limit Remaining",
                    window: "5h",
                    remaining_fraction: 1,
                    reset_time: "1970-01-01T00:00:00Z"
                  }
                ]
              }
            ]
          }
        }
      })
    );
    expect(epochOnly.buckets[0]?.remainingPercent).toBe(100);
    expect(epochOnly.buckets[0]?.resetAt).toBeNull();

    expect(() => parseAgyUsageJson(JSON.stringify({ status: "ERROR", error: "not logged in" }))).toThrow(
      /ERROR.*not logged in/
    );
    expect(() =>
      parseAgyUsageJson(
        JSON.stringify({
          status: "SUCCESS",
          command: { name: "usage", data: { groups: [{ name: "Claude and GPT models", buckets: [] }] } }
        })
      )
    ).toThrow(/Gemini quota group not found/);
  });

  test("fetchAgyQuota runs `<command> usage --json` with sanitized acp.env", async () => {
    let seenCommand = "";
    let seenArgs: readonly string[] = [];
    let seenEnv: NodeJS.ProcessEnv = {};
    const fakeSpawner: AgyQuotaSpawner = (cmd, args, options) => {
      seenCommand = cmd;
      seenArgs = args;
      seenEnv = options.env;
      const emitter = new EventEmitter();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      queueMicrotask(() => {
        stdout.end(`${SAMPLE_AGY_JSON}\n`);
        stderr.end();
        emitter.emit("close", 0);
      });
      return Object.assign(emitter, {
        stdout,
        stderr,
        kill: () => true
      });
    };

    const snapshot = await fetchAgyQuota(
      {
        preset: "agy",
        command: "agy",
        args: ["acp"],
        appDataDir: "mandate-acp",
        env: {
          HTTPS_PROXY: "http://127.0.0.1:7890",
          MANDATE_MCP_TOKEN: "should-be-blocked"
        }
      },
      { spawner: fakeSpawner }
    );
    expect(seenCommand).toBe("agy");
    expect(seenArgs).toEqual(["usage", "--json"]);
    expect(seenEnv.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(seenEnv.MANDATE_MCP_TOKEN).toBeUndefined();
    expect(snapshot.groupName).toBe("Gemini Models");
    expect(snapshot.buckets.map((b) => b.remainingPercent)).toEqual([71, 70]);
  });

  test("SettingsService.listAcpQuotas caches, coalesces single-flight, skips non-agy, and invalidates on config save", async () => {
    const configStore = createMemoryConfigStore({
      models: {
        default: { model: "openai/gpt-5" },
        providers: {
          openai: { type: "openai", apiKey: "sk-test", models: [{ id: "gpt-5" }] },
          customacp: { type: "acp", acp: { preset: "custom", command: "custom-cli", args: [] }, models: [{ id: "m1" }] },
          agy: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "mandate-acp" }, models: [{ id: "gemini-2.5-pro" }] }
        }
      }
    });

    let calls = 0;
    let shouldFail = false;
    let releaseSlow: (() => void) | null = null;
    const service = new SettingsService({
      configStore,
      fetchAgyQuota: async () => {
        calls++;
        if (releaseSlow) {
          await new Promise<void>((resolve) => {
            const done = releaseSlow;
            releaseSlow = null;
            setTimeout(() => {
              done?.();
              resolve();
            }, 30);
          });
        }
        if (shouldFail) throw new Error("proxy down");
        return {
          groupName: "Gemini Models",
          buckets: [
            { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remainingFraction: 0.71, remainingPercent: 71, resetAt: "2026-12-02T13:09:22.000Z" },
            { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remainingFraction: 0.7, remainingPercent: 70, resetAt: "2026-12-08T06:12:44.000Z" }
          ]
        };
      }
    });

    // Coalesces concurrent requests into one fetch.
    releaseSlow = () => {};
    const [r1, r2] = await Promise.all([service.listAcpQuotas(), service.listAcpQuotas()]);
    expect(calls).toBe(1);
    expect(r1.providers.map((p) => p.providerName)).toEqual(["agy"]);
    expect(r2.providers.length).toBe(1);

    // Subsequent call within TTL returns cached entry without re-running CLI.
    const r3 = await service.listAcpQuotas();
    expect(calls).toBe(1);
    expect(r3.providers[0]?.status === "ok" && r3.providers[0].cached).toBe(true);

    // Explicit refresh bypasses cache.
    const r4 = await service.listAcpQuotas({ providerName: "agy", refresh: true });
    expect(calls).toBe(2);
    expect(r4.providers[0]?.status === "ok" && r4.providers[0].cached).toBe(false);

    // Errors are never cached so retry hits fetcher immediately.
    shouldFail = true;
    const rErr = await service.listAcpQuotas({ refresh: true });
    expect(calls).toBe(3);
    expect(rErr.providers[0]?.status).toBe("error");
    shouldFail = false;
    const rRecovered = await service.listAcpQuotas();
    expect(calls).toBe(4);
    expect(rRecovered.providers[0]?.status).toBe("ok");

    // Updating provider config invalidates the cache.
    service.updateConfig({
      models: {
        providers: {
          openai: { type: "openai", apiKey: "sk-test", models: [{ id: "gpt-5" }] },
          agy: {
            type: "acp",
            acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "mandate-acp", env: { HTTPS_PROXY: "http://127.0.0.1:7890" } },
            models: [{ id: "gemini-2.5-pro" }]
          }
        }
      }
    });
    await service.listAcpQuotas();
    expect(calls).toBe(5);
  });

  test("ThreadModels marks acpQuota only on agy ACP provider groups", () => {
    const dir = makeTempDir("mandate-acp-quota-tm-");
    const store = new MandateStore(dir);
    cleanups.push(() => store.db.close());
    const agentStore = new AgentStore(store.db);
    const mgr = agentStore.createManagerThread("Manager");

    const cfg = loadConfig(
      dir,
      createMemoryConfigStore({
        models: {
          default: { model: "openai/gpt-5" },
          providers: {
            openai: { type: "openai", apiKey: "sk-test", models: [{ id: "gpt-5" }] },
            customacp: { type: "acp", acp: { preset: "custom", command: "cli", args: [] }, models: [{ id: "m1" }] },
            agy: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "mandate-acp" }, models: [{ id: "gemini-2.5-pro" }] }
          }
        }
      })
    );
    const providers = createAgentRuntimeProviders(cfg);
    const recorders = createAgentRuntimeLlmRecorders({ config: cfg, store });
    const router = createAgentModelRouter({
      config: () => cfg,
      providers: () => providers,
      recorders: () => recorders,
      store,
      scopeOf: (id) => agentStore.getThreadById(id)?.scope,
      parentOf: () => undefined
    });
    const tm = createThreadModels({ config: () => cfg, agentStore, router });
    const state = tm.state(mgr.id)!;
    expect(state.choices.map((g) => [g.providerName, Boolean(g.acpQuota)])).toEqual([
      ["openai", false],
      ["customacp", false],
      ["agy", true]
    ]);
  });
});
