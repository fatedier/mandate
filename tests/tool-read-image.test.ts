import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolImageResultContent } from "../src/shared/agent-message-types.js";
import { MODEL_IMAGE_LONG_SIDE } from "../src/server/modules/agent/model-images.js";
import { buildFileToolPacks } from "../src/server/modules/agent/tool-packs.js";
import { createAiSdkLanguageModel } from "../src/server/modules/llm/ai-sdk-model-factory.js";
import { providerInstanceSupportsToolResultImages } from "../src/server/runtime/agent-scopes.js";
import { buildReadFileTool, readFileTool } from "../src/server/modules/agent/tools/read-file.js";
import { tempDir } from "./helpers/temp.js";
import { toolContext, workerToolContext } from "./helpers/typed.js";

// `read` returns an image itself: PNG, JPEG, WebP or GIF, told by its first
// bytes. Past 5MB it is scaled down first. There is one read: the agents',
// the dream's and a skill review's are the same tool, each with the image
// checks of its own models.

const ICON = new Uint8Array(fs.readFileSync("assets/pwa/icon-512.png"));
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

const ctx = (dir: string) => workerToolContext(fs.realpathSync(dir), { threadId: "thread-1", wakeId: "wake-1" });
const read = buildReadFileTool({ images: {} });
const image = (out: unknown) => out as ToolImageResultContent;
const metaOf = (data: string) => new Bun.Image(new Uint8Array(Buffer.from(data, "base64"))).metadata();

function file(dir: string, name: string, bytes: Uint8Array | string): string {
  const target = path.join(fs.realpathSync(dir), name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes);
  return target;
}

test("read: a PNG comes back as the image itself, under its display path", async () => {
  const wd = tempDir("md-read-image-");
  const target = file(wd, "shots/home.png", PNG_HEADER);
  const out = image(await read.handler({ path: target }, ctx(wd)));
  expect(out.type).toBe("view_image_result");
  expect(out.message).toBe("Viewed image: shots/home.png");
  expect(out.image).toMatchObject({ type: "image", name: "home.png", displayPath: "shots/home.png", mediaType: "image/png", data: PNG_HEADER.toString("base64"), sizeBytes: PNG_HEADER.length });
  expect(out.image.id).toStartWith("img-thread-1-wake-1-");
});

test("read: JPEG, WebP and GIF are told by their bytes, whatever the file is called", async () => {
  const wd = tempDir("md-read-image-");
  const webp = await new Bun.Image(ICON).webp().bytes();
  const cases: [string, Uint8Array, string][] = [
    ["photo.txt", new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), "image/jpeg"],
    ["pic.dat", webp, "image/webp"],
    ["anim", new Uint8Array(Buffer.from("GIF89a\x01\x00\x01\x00", "latin1")), "image/gif"]
  ];
  for (const [name, bytes, mediaType] of cases) {
    expect([name, image(await read.handler({ path: file(wd, name, bytes) }, ctx(wd))).image.mediaType]).toEqual([name, mediaType]);
  }
});

test("read: there is one read, and it says it returns images", () => {
  expect(readFileTool.description).toBe(read.description);
  expect(read.description).toBe(
    "Read a file inside the current scope. The path must be absolute. A text file returns in cat -n style with " +
    "1-based line numbers. By default, reads up to 2000 lines from the start. Use optional 1-based offset and line " +
    "limit for long files. Lines longer than 2000 characters are truncated. A PNG, JPEG, WebP or GIF image returns as " +
    "the image itself; one over 5MB is scaled down first. PDFs and other binary files are rejected."
  );
});

test("read: an image over the byte limit comes back scaled down, and what it keeps is that copy", async () => {
  const wd = tempDir("md-read-image-");
  const png = await new Bun.Image(ICON).resize(3000, 1000).png().bytes();
  const target = file(wd, "wide.png", png);
  const out = image(await buildReadFileTool({ images: { limits: { maxBytes: png.length - 1 } } }).handler({ path: target }, ctx(wd)));
  expect(out.message).toBe("Viewed image: wide.png");
  expect(out.image.mediaType).toBe("image/png");
  expect(await metaOf(out.image.data)).toMatchObject({ width: MODEL_IMAGE_LONG_SIDE, height: 667 });
  expect(out.image.sizeBytes).toBe(Buffer.from(out.image.data, "base64").length);
  expect(out.image.sizeBytes < png.length).toBe(true);
});

test("read: an image at the byte limit is kept as it is", async () => {
  const wd = tempDir("md-read-image-");
  const png = await new Bun.Image(ICON).resize(3000, 1000).png().bytes();
  const out = image(await buildReadFileTool({ images: { limits: { maxBytes: png.length } } }).handler({ path: file(wd, "wide.png", png) }, ctx(wd)));
  expect(out.image.data).toBe(Buffer.from(png).toString("base64"));
});

test("read: an image it cannot make small enough, or will not decode, is refused in words", async () => {
  const wd = tempDir("md-read-image-");
  const target = file(wd, "wide.png", await new Bun.Image(ICON).resize(3000, 1000).png().bytes());
  await expect(buildReadFileTool({ images: { limits: { maxBytes: 10, maxPixels: 1000 } } }).handler({ path: target }, ctx(wd)))
    .rejects.toThrow(/^image is too large to read: over 50 million pixels$/);
  await expect(buildReadFileTool({ images: { limits: { maxBytes: 10 } } }).handler({ path: target }, ctx(wd)))
    .rejects.toThrow(/^image is still over 5MB after scaling down$/);
});

test("read: a model without images, or a route that cannot carry one back, refuses the image; a text file still reads", async () => {
  const wd = tempDir("md-read-image-");
  const png = file(wd, "shot.png", PNG_HEADER);
  const text = file(wd, "notes.txt", "hello\n");
  const noImages = buildReadFileTool({ images: { supportsImages: () => false } });
  const noToolImages = buildReadFileTool({ images: { supportsToolResultImages: () => false } });
  await expect(noImages.handler({ path: png }, ctx(wd))).rejects.toThrow(/^current agent model does not support image input$/);
  await expect(noToolImages.handler({ path: png }, ctx(wd))).rejects.toThrow(/^current agent model path does not support image file viewing$/);
  for (const tool of [noImages, noToolImages]) expect(await tool.handler({ path: text }, ctx(wd))).toBe("     1\thello\n     2\t");
});

test("read: the guards are asked about the thread and scope that read", async () => {
  const wd = tempDir("md-read-image-");
  const asked: unknown[] = [];
  const tool = buildReadFileTool({ images: { supportsImages: ({ threadId, scope }) => { asked.push([threadId, scope.kind]); return true; } } });
  await tool.handler({ path: file(wd, "shot.png", PNG_HEADER) }, ctx(wd));
  expect(asked).toEqual([["thread-1", "worker"]]);
});

test("read: a .png holding text returns the text; an empty one says it is empty", async () => {
  const wd = tempDir("md-read-image-");
  expect(await read.handler({ path: file(wd, "fake.png", "not an image\n") }, ctx(wd))).toBe("     1\tnot an image\n     2\t");
  expect(await read.handler({ path: file(wd, "empty.png", "") }, ctx(wd))).toBe("<system-reminder>Warning: the file exists but is empty.</system-reminder>");
});

test("read: another binary is refused naming the images it reads; readFileTool reads an image too", async () => {
  const wd = tempDir("md-read-image-");
  for (const tool of [read, readFileTool]) {
    await expect(tool.handler({ path: file(wd, "blob.bin", new Uint8Array([1, 0, 2, 0])) }, ctx(wd)))
      .rejects.toThrow(/^file appears to be a binary file, read supports text files and PNG, JPEG, WebP or GIF images$/);
  }
  expect(image(await readFileTool.handler({ path: file(wd, "shot.png", PNG_HEADER) }, ctx(wd))).image.mediaType).toBe("image/png");
});

test("read: a missing image, a directory and a relative path are what they were", async () => {
  const wd = tempDir("md-read-image-");
  expect(await read.handler({ path: path.join(fs.realpathSync(wd), "nope.png") }, ctx(wd))).toBe("File does not exist.");
  fs.mkdirSync(path.join(wd, "dir.png"));
  await expect(read.handler({ path: path.join(fs.realpathSync(wd), "dir.png") }, ctx(wd))).rejects.toThrow(/path is a directory/);
  file(wd, "shot.png", PNG_HEADER);
  await expect(read.handler({ path: "shot.png" }, ctx(wd))).rejects.toThrow(/path must be absolute for read/);
});

test("read: a manager's or the personal agent's scope reads an image anywhere; a worker's does not", async () => {
  // A real image outside every scratch and data root: this repository's own icon.
  const icon = fs.realpathSync(path.resolve("assets/pwa/icon-192.png"));
  const wd = fs.realpathSync(tempDir("md-read-image-anywhere-"));
  const manager = toolContext({ threadId: "thread-1", wakeId: "wake-1", scope: { kind: "manager", managerDir: wd, projectWorkingDirs: [] } });
  expect(image(await read.handler({ path: icon }, manager)).image).toMatchObject({ mediaType: "image/png", displayPath: "icon-192.png" });
  await expect(read.handler({ path: icon }, ctx(wd))).rejects.toThrow(/path is outside worker scope/);
});

// The agents' file pack: its read is the one that returns images, held to
// the thread's model and route; there is no view_image.
const packRead = (input: Parameters<typeof buildFileToolPacks>[1]) =>
  buildFileToolPacks("worker", input)[0]!.tools.find((tool) => tool.name === "read")!;

test("buildFileToolPacks: no view_image; its read says it returns images", () => {
  const tools = buildFileToolPacks("worker", { supportsInputForThread: () => false, supportsToolResultImagesForThread: () => false })[0]!.tools;
  expect(tools.map((tool) => tool.name)).not.toContain("view_image");
  expect(tools.find((tool) => tool.name === "read")!.description).toBe(read.description);
});

test("buildFileToolPacks: its read returns an image when the thread's model and route take one, and refuses it when not", async () => {
  const wd = tempDir("md-read-image-");
  const target = file(wd, "screenshot.png", PNG_HEADER);
  const takes = packRead({ supportsInputForThread: (_threadId, input) => input === "image", supportsToolResultImagesForThread: () => true });
  expect(image(await takes.handler({ path: target }, ctx(wd))).image.data).toBe(PNG_HEADER.toString("base64"));
  const noModel = packRead({ supportsInputForThread: () => false, supportsToolResultImagesForThread: () => true });
  await expect(noModel.handler({ path: target }, ctx(wd))).rejects.toThrow(/^current agent model does not support image input$/);
  const noRoute = packRead({ supportsInputForThread: (_threadId, input) => input === "image", supportsToolResultImagesForThread: () => false });
  await expect(noRoute.handler({ path: target }, ctx(wd))).rejects.toThrow(/^current agent model path does not support image file viewing$/);
});

test("read: an openai-compatible Responses route carries the image back; its Chat route does not", async () => {
  const wd = tempDir("md-read-image-");
  const target = file(wd, "screenshot.png", PNG_HEADER);
  const model = (api?: "chat") => createAiSdkLanguageModel({
    provider: "openai-compatible",
    model: "gpt-5.5",
    apiKey: "sk-test",
    baseURL: "https://proxy.example/v1",
    ...(api ? { openaiModelApi: api } : {})
  })!;
  const meta = { provider: "openai-compatible" };
  const over = (api?: "chat") => buildReadFileTool({ images: { supportsImages: () => true, supportsToolResultImages: () => providerInstanceSupportsToolResultImages({ meta, model: model(api) }) } });
  expect(image(await over().handler({ path: target }, ctx(wd))).type).toBe("view_image_result");
  await expect(over("chat").handler({ path: target }, ctx(wd))).rejects.toThrow(/^current agent model path does not support image file viewing$/);
});
