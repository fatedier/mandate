import { expect, test } from "bun:test";
import { Hono } from "hono";
import { createBunWebSocket } from "hono/bun";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { stub } from "./helpers/typed.js";
import { LocalMemoryProvider } from "../src/server/modules/memory/local-provider.js";
import { memoryEntryHistory } from "../src/server/modules/memory/browse.js";
import { memoryModule } from "../src/server/modules/memory/module.js";
import type { AppDeps } from "../src/server/app/deps.js";
import type { MemoryEntriesResponse } from "../src/shared/api-contracts.js";
import { updateMemory } from "./helpers/memory-writes.js";

// A change of a memory's text keeps the version it replaced, one back, and
// when it was replaced. An extraction's rewrite is marked as such; any later
// change of the text drops the mark, so the mark always speaks of the last
// change and the version kept is the one that change replaced.

const { upgradeWebSocket } = createBunWebSocket();

function setup(prefix: string) {
  const env = freshStoresEnv(prefix);
  const provider = new LocalMemoryProvider(env.store.db);
  const app = new Hono();
  memoryModule.mountRoutes?.(app, { deps: stub<AppDeps>({ store: env.store }), upgradeWebSocket });
  return { env, provider, app };
}

const remember = (provider: LocalMemoryProvider, content: string, metadata?: Record<string, unknown>) =>
  provider.remember({ scope: "user", type: "preference", source: "agent", content, ...(metadata ? { metadata } : {}) });

test("the entries list can ask for what an extraction rewrote last, newest rewrite first", async () => {
  const { provider, app } = setup("md-memory-last-update-list-");
  const first = await remember(provider, "one");
  const second = await remember(provider, "two");
  const later = await remember(provider, "three");
  await remember(provider, "never rewritten");
  await updateMemory(provider, { id: first.id, content: "one, more", byExtraction: "extract_1" });
  await Bun.sleep(2);
  await updateMemory(provider, { id: second.id, content: "two, more", byExtraction: "extract_2" });
  await updateMemory(provider, { id: later.id, content: "three, more", byExtraction: "extract_3" });
  await Bun.sleep(2);
  await updateMemory(provider, { id: later.id, content: "three, dreamed", metadata: {} });
  // Moved after its rewrite: still placed by the rewrite.
  await updateMemory(provider, { id: first.id, scope: "project", projectId: "proj_1" });
  const body = await (await app.request("/api/memory/entries?status=all&updated=1&limit=25")).json() as MemoryEntriesResponse;
  expect(body.entries.map((entry) => entry.id)).toEqual([second.id, first.id]);
  expect(body.total).toBe(2);
});

test("the history tells an extraction's rewrite, with what it added", async () => {
  const { env, provider } = setup("md-memory-last-update-history-");
  const added = await remember(provider, "Delete only what this task made.");
  const rewritten = await updateMemory(provider, { id: added.id, content: "Delete only what this task made. In a shared folder, check for other threads' files first.", byExtraction: "extract_1" });
  const events = memoryEntryHistory(env.store.db, added.id)!.events;
  expect(events[0]).toEqual({ at: rewritten.updatedAt, text: "Updated from a conversation", detail: "Added: In a shared folder, check for other threads' files first." });

  // Said anew rather than added to: no "Added".
  const reworded = await remember(provider, "Replies are short.");
  await updateMemory(provider, { id: reworded.id, content: "Keep every reply short.", byExtraction: "extract_2" });
  expect(memoryEntryHistory(env.store.db, reworded.id)!.events[0]).toEqual(expect.objectContaining({ text: "Updated from a conversation" }));
  expect(memoryEntryHistory(env.store.db, reworded.id)!.events[0]).not.toHaveProperty("detail");

  // Changed since by someone else: not told.
  await updateMemory(provider, { id: added.id, content: "Delete only what this task made, and look first.", metadata: {} });
  expect(memoryEntryHistory(env.store.db, added.id)!.events.map((event) => event.text)).not.toContain("Updated from a conversation");
});
