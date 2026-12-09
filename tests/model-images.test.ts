import { expect, test } from "bun:test";
import fs from "node:fs";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS, MODEL_IMAGE_LONG_SIDE, ModelImageFitter, scaleDownImage, type ModelImage } from "../src/server/modules/agent/model-images.js";
import { readImageBytes } from "../src/server/modules/agent/message-image-blobs.js";

// An image a model is sent is at most 2000 px on its longer side: a provider
// may refuse a long, narrow screenshot whose 2000 px copy it takes.
// The stored image is left as it is: the page shows the original.

const ICON = new Uint8Array(fs.readFileSync("assets/pwa/icon-512.png"));
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const sized = async (width: number, height: number, kind: "png" | "jpeg" = "png") => {
  const image = new Bun.Image(ICON).resize(width, height);
  return (kind === "png" ? image.png() : image.jpeg()).bytes();
};
/** Made once for the file: a tall PNG and a wide JPEG past 2000 px, and a PNG within it. */
const IMAGES = { tall: await sized(300, 2400), wide: await sized(2400, 800, "jpeg"), small: await sized(1200, 800) };

function thread(images: { tall: Uint8Array; wide: Uint8Array; small: Uint8Array }) {
  const env = freshStoresEnv("md-model-images-");
  const t = env.agentStore.createManagerThread("Report page");
  const attached = (id: string, bytes: Uint8Array, mediaType: string) => ({ type: "image" as const, id, name: `${id}.img`, mediaType, data: base64(bytes), sizeBytes: bytes.length });
  env.agentStore.appendMessage({ threadId: t.id, role: "user", source: "user", content: { type: "text", text: "look", attachments: [attached("att_tall", images.tall, "image/png"), attached("att_small", images.small, "image/png")] } });
  env.agentStore.appendMessage({ threadId: t.id, role: "tool", source: "self", content: { type: "tool_result", toolCallId: "c1", toolName: "view_image", result: { type: "view_image_result", message: "Viewed image: wide.jpg", image: { ...attached("img_wide", images.wide, "image/jpeg"), name: "wide.jpg", displayPath: "wide.jpg" } } } });
  return { env, messages: () => env.agentStore.getActiveMessages(t.id) };
}

const metaOf = (data: string) => new Bun.Image(new Uint8Array(Buffer.from(data, "base64"))).metadata();

test("an image longer than 2000 px on a side goes at 2000, in its own kind; the stored one is left", async () => {
  const images = IMAGES;
  const { env, messages } = thread(images);
  const fitter = new ModelImageFitter();
  const [said, viewed] = messages();
  const fitted = await fitter.prepare([said!, viewed!], { dataDir: env.dir });
  const saidAtts = (said!.content as { attachments: Array<{ id: string; data: string; blobId?: string; mediaType: string }> }).attachments;
  const viewedImg = (viewed!.content as { result: { image: { id: string; data: string; blobId?: string; mediaType: string } } }).result.image;
  const tall = fitted.forModel(saidAtts[0]!, said!.id)!;
  expect(tall.mediaType).toBe("image/png");
  expect(await metaOf(tall.data)).toMatchObject({ format: "png", width: 250, height: MODEL_IMAGE_LONG_SIDE });
  const wide = fitted.forModel(viewedImg, viewed!.id)!;
  expect(wide.mediaType).toBe("image/jpeg");
  expect(await metaOf(wide.data)).toMatchObject({ format: "jpeg", width: MODEL_IMAGE_LONG_SIDE, height: 667 });
  // Within 2000 px: as it is.
  expect(fitted.forModel(saidAtts[1]!, said!.id)).toBeNull();
  // Stored originals remain untouched on disk.
  expect(readImageBytes(said!.threadId, saidAtts[0]!, env.dir)).toEqual(Uint8Array.from(images.tall));
  expect(readImageBytes(viewed!.threadId, viewedImg, env.dir)).toEqual(Uint8Array.from(images.wide));
}, 30_000);

test("an image is fitted once; another message's, or one Bun cannot read, goes as it is", async () => {
  const images = IMAGES;
  const { env, messages } = thread(images);
  let fits = 0;
  const fitter = new ModelImageFitter({ fit: async () => { fits += 1; return { data: "AAAA", mediaType: "image/png" }; } });
  const first = await fitter.prepare(messages(), { dataDir: env.dir });
  const again = await fitter.prepare(messages(), { dataDir: env.dir });
  expect(fits).toBe(3);
  const said = messages()[0]!;
  const tallImg = (said.content as { attachments: Array<{ id: string; data: string; blobId?: string; mediaType: string }> }).attachments[0]!;
  expect(again.forModel(tallImg, said.id)).toEqual({ data: "AAAA", mediaType: "image/png" });
  // Another message's image of that id is not this one.
  expect(first.forModel(tallImg, "msg_other")).toBeNull();
  const garbled = new ModelImageFitter();
  const bytes = new Uint8Array(4096).map((_, i) => (i * 7) % 251);
  const badEnv = freshStoresEnv("md-model-images-bad-");
  const t = badEnv.agentStore.createManagerThread("x");
  badEnv.agentStore.appendMessage({ threadId: t.id, role: "user", source: "user", content: { type: "text", text: "", attachments: [{ type: "image", id: "bad", mediaType: "image/png", data: base64(bytes), sizeBytes: bytes.length }] } });
  const active = badEnv.agentStore.getActiveMessages(t.id);
  const badImg = (active[0]!.content as { attachments: Array<{ id: string; data: string; blobId?: string; mediaType: string }> }).attachments[0]!;
  const fittedBad = await garbled.prepare(active, { dataDir: badEnv.dir });
  expect(fittedBad.forModel(badImg, active[0]!.id)).toBeNull();
}, 30_000);

// A prompt keeps the copies made for it: the shared cache letting the oldest
// go (or another thread's images pushing them out) must not send an original
// in their place.
test("a prompt keeps every image fitted for it, though the cache let some go", async () => {
  const images = IMAGES;
  const { env, messages } = thread(images);
  const fitter = new ModelImageFitter({ keepBytes: 1, fit: async (bytes) => ({ data: base64(bytes.slice(0, 12)), mediaType: "image/png" }) });
  const active = messages();
  const fitted = await fitter.prepare(active, { dataDir: env.dir });
  const [said, viewed] = active;
  const saidAtts = (said!.content as { attachments: Array<{ id: string; data: string; blobId?: string; mediaType: string }> }).attachments;
  const viewedImg = (viewed!.content as { result: { image: { id: string; data: string; blobId?: string; mediaType: string } } }).result.image;
  expect(fitted.forModel(saidAtts[0]!, said!.id)).not.toBeNull();
  expect(fitted.forModel(saidAtts[1]!, said!.id)).not.toBeNull();
  expect(fitted.forModel(viewedImg, viewed!.id)).not.toBeNull();
}, 30_000);

// A screenshot viewed again under the same path keeps its image id; two such,
// of one length, are still two images.
test("two images under one id and one length are told apart by their message", async () => {
  const env = freshStoresEnv("md-model-images-same-id-");
  const t = env.agentStore.createManagerThread("x");
  const before = new Uint8Array(3000).fill(1);
  const after = new Uint8Array(3000).fill(2);
  const view = (bytes: Uint8Array) => env.agentStore.appendMessage({ threadId: t.id, role: "tool", source: "self", content: { type: "tool_result", toolCallId: "c", toolName: "view_image", result: { type: "view_image_result", message: "Viewed image: page.png", image: { type: "image", id: "img_same", name: "page.png", displayPath: "page.png", mediaType: "image/png", data: base64(bytes), sizeBytes: bytes.length } } } });
  const first = view(before);
  const second = view(after);
  const fitter = new ModelImageFitter({ fit: async (bytes) => ({ data: `FIT-${bytes[0]}`, mediaType: "image/png" }) });
  const fitted = await fitter.prepare(env.agentStore.getActiveMessages(t.id), { dataDir: env.dir });
  const firstImg = (first.content as { result: { image: { id: string; data: string; blobId?: string; mediaType: string } } }).result.image;
  const secondImg = (second.content as { result: { image: { id: string; data: string; blobId?: string; mediaType: string } } }).result.image;
  expect(fitted.forModel(firstImg, first.id)?.data).toBe("FIT-1");
  expect(fitted.forModel(secondImg, second.id)?.data).toBe("FIT-2");
});

// An image too big to keep is scaled down once, when it is read: fitted to
// 2000 px in its own kind; one that is still too big, or within 2000 px
// already, as JPEG; past the pixel limit it is not decoded at all.
const scaled = (out: ModelImage | string) => {
  if (typeof out === "string") throw new Error(`expected an image, got ${out}`);
  return { ...out, bytes: Buffer.from(out.data, "base64").length };
};

test("scaleDownImage: the limits are 5MB and 50 million pixels", () => {
  expect([MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS]).toEqual([5 * 1024 * 1024, 50_000_000]);
});

test("scaleDownImage: a wide image over the byte limit comes back fitted to 2000 px in its own kind", async () => {
  const png = await sized(3000, 1000);
  const out = scaled(await scaleDownImage(png, "image/png", { maxBytes: png.length - 1 }));
  expect(out.mediaType).toBe("image/png");
  expect(await metaOf(out.data)).toMatchObject({ format: "png", width: MODEL_IMAGE_LONG_SIDE, height: 667 });
  expect(out.bytes <= png.length - 1).toBe(true);
});

test("scaleDownImage: a JPEG over the byte limit stays JPEG", async () => {
  const jpeg = await sized(3000, 1000, "jpeg");
  const out = scaled(await scaleDownImage(jpeg, "image/jpeg", { maxBytes: jpeg.length - 1 }));
  expect(out.mediaType).toBe("image/jpeg");
  expect(await metaOf(out.data)).toMatchObject({ format: "jpeg", width: MODEL_IMAGE_LONG_SIDE });
});

test("scaleDownImage: an image within 2000 px already but over the byte limit becomes JPEG at its size", async () => {
  const png = await sized(1500, 1000);
  const out = scaled(await scaleDownImage(png, "image/png", { maxBytes: png.length - 1 }));
  expect(out.mediaType).toBe("image/jpeg");
  expect(await metaOf(out.data)).toMatchObject({ format: "jpeg", width: 1500, height: 1000 });
  expect(out.bytes <= png.length - 1).toBe(true);
});

test("scaleDownImage: a fitted PNG still over the byte limit goes as JPEG", async () => {
  const png = await sized(3000, 1000);
  const fittedPng = await new Bun.Image(png).resize(MODEL_IMAGE_LONG_SIDE, MODEL_IMAGE_LONG_SIDE, { fit: "inside" }).png().bytes();
  const out = scaled(await scaleDownImage(png, "image/png", { maxBytes: fittedPng.length - 1 }));
  expect(out.mediaType).toBe("image/jpeg");
  expect(await metaOf(out.data)).toMatchObject({ format: "jpeg", width: MODEL_IMAGE_LONG_SIDE });
});

test("scaleDownImage: still over the limit after both is still-too-big", async () => {
  const png = await sized(3000, 1000);
  expect(await scaleDownImage(png, "image/png", { maxBytes: 10 })).toBe("still-too-big");
});

test("scaleDownImage: past the pixel limit is too-many-pixels, not decoded", async () => {
  const png = await sized(3000, 1000);
  expect(await scaleDownImage(png, "image/png", { maxBytes: 10, maxPixels: 1000 })).toBe("too-many-pixels");
});
