import { expect, test } from "bun:test";
import fs from "node:fs";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { MODEL_IMAGE_LONG_SIDE, ModelImageFitter, scaleDownImage, type ModelImage } from "../src/server/modules/agent/model-images.js";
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

// An image too big to keep is scaled down once, when it is read: fitted to
// 2000 px in its own kind; one that is still too big, or within 2000 px
// already, as JPEG; past the pixel limit it is not decoded at all.
const scaled = (out: ModelImage | string) => {
  if (typeof out === "string") throw new Error(`expected an image, got ${out}`);
  return { ...out, bytes: Buffer.from(out.data, "base64").length };
};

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
