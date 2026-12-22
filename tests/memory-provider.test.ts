import { expect, test } from "bun:test";
import { LocalMemoryProvider } from "../src/server/modules/memory/local-provider.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { archiveMemory, updateMemory } from "./helpers/memory-writes.js";

// The dream compares stored embeddings to find possible duplicates; it reads
// them here rather than embedding anything itself.
// Archived vectors are parsed the first time a search reaches past the
// visible ones: often thousands at once. They load a batch at a time, with a
// turn for the rest of the server between batches.
test("LocalMemoryProvider: a first search that reaches archived memories lets other work run while their vectors load", async () => {
  const env = freshStoresEnv("md-mem-archived-batches-");
  const provider = new LocalMemoryProvider(env.store.db, { embedder: { model: "test", embed: async () => [1, 0] } });
  for (let i = 0; i < 120; i++) {
    const entry = await provider.remember({ scope: "user", type: "knowledge", source: "agent", content: `Old note ${i}` });
    await archiveMemory(provider, entry.id);
  }
  let ran = false;
  setTimeout(() => { ran = true; }, 0);
  const results = await provider.search({ query: "Old note", maxResults: 5, includeArchived: true });
  expect(ran).toBe(true);
  expect(results).toHaveLength(5);
});

// A lexical hit is read before the query is embedded; changed meanwhile, it
// is shown as it is now when the vector lane also reaches it.
test("LocalMemoryProvider: a lexical hit changed while the query is embedded is shown as it is now", async () => {
  const env = freshStoresEnv("md-mem-changed-while-embedding-");
  let edit: (() => Promise<unknown>) | null = null;
  const vectors: Record<string, number[]> = { "plan A": [1, 0], "plan B": [0.9, 0.1], "rollout steps": [0.5, 0.5], "rollout steps, revised": [0.5, 0.5] };
  const provider = new LocalMemoryProvider(env.store.db, { embedder: { model: "test", embed: async (text) => {
    if (text === "rollout" && edit) { const run = edit; edit = null; await run(); }
    return vectors[text] ?? [1, 0];
  } } });
  await provider.remember({ scope: "user", type: "knowledge", source: "agent", content: "plan A" });
  await provider.remember({ scope: "user", type: "knowledge", source: "agent", content: "plan B" });
  const rollout = await provider.remember({ scope: "user", type: "knowledge", source: "agent", content: "rollout steps" });
  edit = () => updateMemory(provider, { id: rollout.id, content: "rollout steps, revised" });
  const results = await provider.search({ query: "rollout", maxResults: 2 });
  const shown = results.find((r) => r.entry.id === rollout.id);
  expect(shown?.entry.content).toBe("rollout steps, revised");
});
