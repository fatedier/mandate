import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { toAgentClientMessage } from "../src/server/modules/agent/agent-message-dto.js";
import { mountMessageImageRoutes } from "../src/server/modules/agent/message-images.js";
import { MessageDeletion } from "../src/server/modules/agent/message-delete.js";
import { ThreadDeletion } from "../src/server/modules/agent/thread-delete.js";
import { CanvasStore } from "../src/server/modules/canvas/canvas-store.js";
import { prepareAiSdkMessages } from "../src/server/modules/agent/wake-message-adapter.js";
import { threadImagesDir } from "../src/server/platform/fs/resources.js";
import { API_PATHS } from "../src/shared/api-contracts.js";

// A chat page carries each image's address, not its bytes: the bytes come
// when an image is drawn, a thumbnail for the transcript and the original
// when it is opened. The stored message keeps them, for the model.

const ICON = new Uint8Array(fs.readFileSync("assets/pwa/icon-512.png")); // 512×512, under 64 KB
/** Over 64 KB, and no codec reads it: what a stub thumbnail maker is handed
 *  needs only to be too big to be its own thumbnail. */
const OVER_64_KB = new Uint8Array(80 * 1024).map((_, i) => (i * 31) % 251);

function setup() {
  const env = freshStoresEnv("md-message-images-");
  const thread = env.agentStore.createManagerThread("Report page");
  const app = new Hono();
  mountMessageImageRoutes(app, { agentStore: env.agentStore });
  return { env, thread, app };
}

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const viewed = (id: string, bytes: Uint8Array, mediaType = "image/png") => ({
  type: "tool_result" as const, toolCallId: "call_1", toolName: "view_image",
  result: { type: "view_image_result", message: "Viewed image: report.png", image: { type: "image", id, name: "report.png", displayPath: "report.png", mediaType, data: base64(bytes), sizeBytes: bytes.length } }
});
const attached = (id: string, bytes: Uint8Array, mediaType = "image/png") => ({ type: "image" as const, id, name: "screen.png", mediaType, data: base64(bytes), sizeBytes: bytes.length });

test("a page carries each image's address in place of its bytes; on-disk stores externalize bytes to per-thread blobs", () => {
  const { env, thread } = setup();
  const said = env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "Look at this.", attachments: [attached("att_1", ICON)] } });
  const tool = env.agentStore.appendMessage({ threadId: thread.id, role: "tool", source: "self", content: viewed("img_1", ICON) });

  const page = [toAgentClientMessage(said), toAgentClientMessage(tool)];
  expect(page[0]!.content).toMatchObject({ attachments: [{ id: "att_1", mediaType: "image/png", sizeBytes: ICON.length, data: "", url: API_PATHS.agentMessageImage(said.id, "att_1") }] });
  expect(page[1]!.content).toMatchObject({ result: { message: "Viewed image: report.png", image: { id: "img_1", data: "", url: API_PATHS.agentMessageImage(tool.id, "img_1") } } });
  expect(JSON.stringify(page)).not.toContain(base64(ICON).slice(0, 200));
  expect(JSON.stringify(page)).not.toContain("blobId");

  // SQLite row holds only the SHA-256 blobId reference; identical bytes deduplicate to one file.
  const stored = env.agentStore.getMessageById(tool.id)!;
  expect(JSON.stringify(stored.content)).not.toContain(base64(ICON).slice(0, 200));
  const blobId = (stored.content as { result: { image: { blobId?: string } } }).result.image.blobId!;
  expect(blobId).toMatch(/^[0-9a-f]{64}$/);
  const files = fs.readdirSync(threadImagesDir(thread.id, env.dir));
  expect(files).toEqual([`${blobId}.bin`]);
  expect(new Uint8Array(fs.readFileSync(path.join(threadImagesDir(thread.id, env.dir), `${blobId}.bin`)))).toEqual(ICON);
});

test("legacy inline base64 rows still serve, and deleting messages/threads cleans up unreferenced image blobs", async () => {
  const { env, thread, app } = setup();
  // Legacy inline base64 row inserted directly into SQLite (no blobId) still serves.
  const now = new Date().toISOString();
  env.store.db.prepare(
    "insert into agent_messages (id, thread_id, seq, role, source, content, created_at) values (?, ?, 1, 'user', 'user', ?, ?)"
  ).run("msg_legacy_img", thread.id, JSON.stringify({ type: "text", text: "legacy", attachments: [attached("att_leg", ICON)] }), now);
  const legResp = await app.request(API_PATHS.agentMessageImage("msg_legacy_img", "att_leg"));
  expect(legResp.status).toBe(200);
  expect(new Uint8Array(await legResp.arrayBuffer())).toEqual(ICON);

  // Two messages sharing the same image blob: deleting one keeps the file, deleting the second removes it.
  const m1 = env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "one", attachments: [attached("a1", ICON)] } });
  const m2 = env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "two", attachments: [attached("a2", ICON)] } });
  const blobId = (m1.content as { attachments: Array<{ blobId?: string }> }).attachments[0]!.blobId!;
  const blobPath = path.join(threadImagesDir(thread.id, env.dir), `${blobId}.bin`);
  expect(fs.existsSync(blobPath)).toBe(true);

  const msgDelete = new MessageDeletion({ db: env.store.db, agentStore: env.agentStore });
  expect(msgDelete.delete(thread.id, m2.id).ok).toBe(true);
  expect(fs.existsSync(blobPath)).toBe(true);
  expect(msgDelete.delete(thread.id, m1.id).ok).toBe(true);
  expect(fs.existsSync(blobPath)).toBe(false);

  // Missing blob file degrades gracefully (404 on HTTP, text placeholder for model replay).
  const m3 = env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "three", attachments: [attached("a3", ICON)] } });
  fs.rmSync(blobPath, { force: true });
  expect((await app.request(API_PATHS.agentMessageImage(m3.id, "a3"))).status).toBe(404);
  const replayed = prepareAiSdkMessages([m3], { includeImages: true, imageDataDir: env.dir });
  expect(JSON.stringify(replayed)).toContain("Image attachment unavailable");

  // Deleting an archived thread removes its thread images directory.
  const m4 = env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "four", attachments: [attached("a4", ICON)] } });
  expect(fs.existsSync(blobPath)).toBe(true);
  expect(m4.id).toBeTruthy();
  env.agentStore.archiveThread(thread.id);
  const threadDel = new ThreadDeletion({ db: env.store.db, agentStore: env.agentStore, canvases: new CanvasStore(env.store.db, env.dir) });
  expect(threadDel.delete(thread.id).ok).toBe(true);
  expect(fs.existsSync(threadImagesDir(thread.id, env.dir))).toBe(false);
});

test("an image's address serves the original, kept a year by the browser that asked", async () => {
  const { env, thread, app } = setup();
  const said = env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "", attachments: [attached("att_1", ICON)] } });
  const response = await app.request(API_PATHS.agentMessageImage(said.id, "att_1"));
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("image/png");
  expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(ICON);
});

test("a thumbnail is a WebP at most 400 wide; a small image is its own thumbnail", async () => {
  const { env, thread, app } = setup();
  const tall = await new Bun.Image(ICON).resize(1200, 4200).png().bytes();
  const big = env.agentStore.appendMessage({ threadId: thread.id, role: "tool", source: "self", content: viewed("img_tall", tall) });
  const small = env.agentStore.appendMessage({ threadId: thread.id, role: "tool", source: "self", content: viewed("img_small", ICON) });

  const thumb = await app.request(`${API_PATHS.agentMessageImage(big.id, "img_tall")}?size=thumb`);
  expect(thumb.status).toBe(200);
  expect(thumb.headers.get("content-type")).toBe("image/webp");
  expect(thumb.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  const bytes = new Uint8Array(await thumb.arrayBuffer());
  expect(await new Bun.Image(bytes).metadata()).toMatchObject({ format: "webp", width: 400, height: 1400 });
  expect(bytes.length < tall.length / 4).toBe(true);

  const same = await app.request(`${API_PATHS.agentMessageImage(small.id, "img_small")}?size=thumb`);
  expect(same.headers.get("content-type")).toBe("image/png");
  expect(new Uint8Array(await same.arrayBuffer())).toEqual(ICON);
});

test("an image that cannot be made smaller is served whole", async () => {
  const { env, thread, app } = setup();
  const tool = env.agentStore.appendMessage({ threadId: thread.id, role: "tool", source: "self", content: viewed("img_bad", OVER_64_KB) });
  const response = await app.request(`${API_PATHS.agentMessageImage(tool.id, "img_bad")}?size=thumb`);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("image/png");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(OVER_64_KB);
});

test("only a raster image of the message named is served", async () => {
  const { env, thread, app } = setup();
  const tool = env.agentStore.appendMessage({ threadId: thread.id, role: "tool", source: "self", content: viewed("img_1", ICON) });
  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const vector = env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "", attachments: [attached("att_svg", svg, "image/svg+xml")] } });
  for (const path of [
    API_PATHS.agentMessageImage("msg_nope", "img_1"),
    API_PATHS.agentMessageImage(tool.id, "img_other"),
    API_PATHS.agentMessageImage(vector.id, "att_svg")
  ]) {
    expect((await app.request(path)).status).toBe(404);
  }
});

// A thumbnail decodes the whole image: past a size, or more than a couple at
// once, the server's memory runs out (a few very tall screenshots at once
// take hundreds of MiB). Past the cap the original is served; beyond two, the
// rest wait their turn.
test("an image with more pixels than a thumbnail decodes is served whole", async () => {
  const { env, thread, app } = setup();
  // A JPEG: it encodes in a fraction of a PNG's time.
  const huge = await new Bun.Image(ICON).resize(6000, 5000).jpeg().bytes();
  const tool = env.agentStore.appendMessage({ threadId: thread.id, role: "tool", source: "self", content: viewed("img_huge", huge, "image/jpeg") });
  const response = await app.request(`${API_PATHS.agentMessageImage(tool.id, "img_huge")}?size=thumb`);
  expect(response.headers.get("content-type")).toBe("image/jpeg");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(huge));
}, 30_000);

test("no more than two thumbnails are made at once; the rest wait and are still made", async () => {
  const env = freshStoresEnv("md-message-images-gate-");
  const thread = env.agentStore.createManagerThread("Report page");
  let running = 0;
  let most = 0;
  const app = new Hono();
  mountMessageImageRoutes(app, {
    agentStore: env.agentStore,
    makeThumbnail: async () => {
      most = Math.max(most, ++running);
      await Bun.sleep(30);
      running -= 1;
      return new Uint8Array(10);
    }
  });
  const ids = [1, 2, 3, 4, 5].map((n) => env.agentStore.appendMessage({ threadId: thread.id, role: "tool", source: "self", content: viewed(`img_${n}`, OVER_64_KB) }).id);
  const answers = await Promise.all(ids.map((id, i) => app.request(`${API_PATHS.agentMessageImage(id, `img_${i + 1}`)}?size=thumb`)));
  expect(answers.map((answer) => answer.headers.get("content-type"))).toEqual(Array(5).fill("image/webp"));
  expect(most).toBe(2);
}, 30_000);

// Waiting its turn, a thumbnail holds only its address: the image is read
// from its message once it is let in.
test("a thumbnail waiting its turn has not read its image yet", async () => {
  const env = freshStoresEnv("md-message-images-admit-");
  const thread = env.agentStore.createManagerThread("Report page");
  const ids = [1, 2, 3, 4, 5].map((n) => env.agentStore.appendMessage({ threadId: thread.id, role: "tool", source: "self", content: viewed(`img_${n}`, OVER_64_KB) }).id);
  let reads = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const app = new Hono();
  mountMessageImageRoutes(app, {
    agentStore: { getMessageById: (id) => { reads += 1; return env.agentStore.getMessageById(id); }, dataDir: () => env.dir },
    makeThumbnail: async () => { await held; return new Uint8Array(10); }
  });
  const answers = Promise.all(ids.map((id, i) => app.request(`${API_PATHS.agentMessageImage(id, `img_${i + 1}`)}?size=thumb`)));
  await Bun.sleep(50);
  expect(reads).toBe(2);
  release();
  expect((await answers).map((answer) => answer.status)).toEqual([200, 200, 200, 200, 200]);
  expect(reads).toBe(5);
}, 30_000);

// A page that has gone no longer needs its thumbnails: one still waiting
// leaves the queue, and is not made.
test("a thumbnail asked for by a page that has gone is not made", async () => {
  const env = freshStoresEnv("md-message-images-abort-");
  const thread = env.agentStore.createManagerThread("Report page");
  const ids = [1, 2, 3, 4, 5].map((n) => env.agentStore.appendMessage({ threadId: thread.id, role: "tool", source: "self", content: viewed(`img_${n}`, OVER_64_KB) }).id);
  const made: number[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const app = new Hono();
  mountMessageImageRoutes(app, {
    agentStore: env.agentStore,
    makeThumbnail: async (bytes) => { made.push(bytes.length); await held; return new Uint8Array(10); }
  });
  const ask = (i: number, signal?: AbortSignal) => app.request(`${API_PATHS.agentMessageImage(ids[i]!, `img_${i + 1}`)}?size=thumb`, signal ? { signal } : {});
  const gone = [new AbortController(), new AbortController()];
  const answers = [ask(0), ask(1), ask(2, gone[0]!.signal), ask(3, gone[1]!.signal), ask(4)];
  await Bun.sleep(50);
  for (const page of gone) page.abort();
  // They leave at once, while the two let in still hold their turns.
  const left = await Promise.race([Promise.all([answers[2]!, answers[3]!]), Bun.sleep(500).then(() => null)]);
  expect(left?.map((answer) => answer.status)).toEqual([499, 499]);
  release();
  const statuses = (await Promise.all(answers)).map((answer) => answer.status);
  expect(made).toHaveLength(3);
  expect([statuses[0], statuses[1], statuses[4]]).toEqual([200, 200, 200]);
}, 30_000);

test("copyConversation copies externalized image blobs to the forked thread so browser and model reads keep working", async () => {
  const env = freshStoresEnv("md-message-images-fork-");
  const source = env.agentStore.createManagerThread("Main");
  const attachedMsg = env.agentStore.appendMessage({
    threadId: source.id,
    role: "user",
    source: "user",
    content: {
      type: "text",
      text: "see screenshot",
      attachments: [attached("img_att", ICON)]
    }
  });
  const viewedMsg = env.agentStore.appendMessage({
    threadId: source.id,
    role: "tool",
    source: "self",
    content: viewed("img_view", ICON)
  });

  const fork = env.agentStore.createSideChatThread();
  const { copied } = env.agentStore.copyConversation(source.id, fork.id);
  expect(copied).toBe(2);

  // Remove the source thread's image directory to prove the fork owns its own copy.
  fs.rmSync(threadImagesDir(source.id, env.dir), { recursive: true, force: true });
  expect(fs.existsSync(threadImagesDir(fork.id, env.dir))).toBe(true);

  const forkedMessages = env.agentStore.getActiveMessages(fork.id);
  const forkedAtt = forkedMessages.find((m) => m.content.type === "text")!;
  const forkedView = forkedMessages.find((m) => m.content.type === "tool_result")!;
  expect(forkedAtt.id).not.toBe(attachedMsg.id);
  expect(forkedView.id).not.toBe(viewedMsg.id);

  const app = new Hono();
  mountMessageImageRoutes(app, { agentStore: env.agentStore });

  const attRes = await app.request(API_PATHS.agentMessageImage(forkedAtt.id, "img_att"));
  expect(attRes.status).toBe(200);
  expect(new Uint8Array(await attRes.arrayBuffer())).toEqual(ICON);

  const viewRes = await app.request(API_PATHS.agentMessageImage(forkedView.id, "img_view"));
  expect(viewRes.status).toBe(200);
  expect(new Uint8Array(await viewRes.arrayBuffer())).toEqual(ICON);
});
