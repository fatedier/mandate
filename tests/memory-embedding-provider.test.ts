import { expect, test } from "bun:test";
import { createMemoryEmbedder } from "../src/server/modules/memory/embedding-provider.js";
import { loadConfig } from "../src/server/config.js";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "./helpers/temp.js";

// An embedding that never answers ends at a deadline: memory extractions run
// one at a time, and one waiting on it forever would hold up every one after
// it.
test("createMemoryEmbedder: an embedding that never answers fails at its deadline", async () => {
  const dir = tempDir("md-memory-embedding-hang-");
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
    models: { providers: { localai: { type: "custom", baseURL: "https://embed.example/v1", apiKey: "embed-key" } } },
    memory: { embedding: { model: "localai/text-embedding-3-small" } }
  }), "utf8");
  const embedder = createMemoryEmbedder(loadConfig(dir), {
    timeoutMs: 50,
    fetch: ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    })) as unknown as typeof fetch
  })!;
  // Raced, so a regression fails here rather than hanging the run.
  const outcome = await Promise.race([
    embedder.embed("a memory").then(() => "answered", () => "failed"),
    Bun.sleep(2_000).then(() => "still waiting")
  ]);
  expect(outcome).toBe("failed");
});
