import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import {
  detectImageFormat,
  saveTerminalImage,
  sweepTerminalImages,
  TERMINAL_IMAGE_TTL_MS,
  TerminalImageError,
  terminalImagesDir
} from "../src/server/modules/sessions/terminal-images.js";
import { mountTerminalRoutes } from "../src/server/modules/sessions/terminal-routes.js";
import type { SessionService } from "../src/server/modules/sessions/session-service.js";
import type { TerminalPinStore } from "../src/server/modules/sessions/terminal-pins-store.js";
import type { TmuxClient } from "../src/server/platform/tmux/tmux.js";
import { API_ROUTES, TERMINAL_IMAGE_MAX_BYTES } from "../src/shared/api-contracts.js";
import { tempDir } from "./helpers/temp.js";
import { stub } from "./helpers/typed.js";

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82
]);

const FAKE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const FAKE_WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
const FAKE_GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00]);
const FAKE_HEIC = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]);

test("detectImageFormat identifies supported formats from magic bytes and rejects non-images", () => {
  expect(detectImageFormat(TINY_PNG)).toEqual({ mediaType: "image/png", ext: "png", passthrough: true });
  expect(detectImageFormat(FAKE_JPEG)).toEqual({ mediaType: "image/jpeg", ext: "jpg", passthrough: true });
  expect(detectImageFormat(FAKE_WEBP)).toEqual({ mediaType: "image/webp", ext: "webp", passthrough: true });
  expect(detectImageFormat(FAKE_GIF)).toEqual({ mediaType: "image/gif", ext: "gif", passthrough: true });
  expect(detectImageFormat(FAKE_HEIC)).toEqual({ mediaType: "image/heic", ext: "heic", passthrough: false });
  expect(detectImageFormat(new TextEncoder().encode("<html>not an image</html>"))).toBeNull();
  expect(detectImageFormat(new Uint8Array(4))).toBeNull();
});

test("saveTerminalImage stores passthrough images, transcodes HEIC to PNG, and enforces size/type validation", async () => {
  const dataDir = tempDir("md-terminal-images-");
  const now = new Date("2026-12-18T08:00:00Z");

  const savedPng = await saveTerminalImage({ bytes: TINY_PNG, dataDir, now });
  expect(savedPng.mediaType).toBe("image/png");
  expect(savedPng.sizeBytes).toBe(TINY_PNG.byteLength);
  expect(savedPng.path.startsWith(terminalImagesDir(dataDir))).toBe(true);
  expect(savedPng.path.endsWith(".png")).toBe(true);
  expect(savedPng.path.includes(" ")).toBe(false);
  expect(new Uint8Array(fs.readFileSync(savedPng.path))).toEqual(TINY_PNG);
  expect(fs.statSync(savedPng.path).mode & 0o777).toBe(0o600);

  let transcodedExt = "";
  const savedHeic = await saveTerminalImage({
    bytes: FAKE_HEIC,
    dataDir,
    now,
    transcode: async (_bytes, _dir, ext) => {
      transcodedExt = ext;
      return TINY_PNG;
    }
  });
  expect(transcodedExt).toBe("heic");
  expect(savedHeic.mediaType).toBe("image/png");
  expect(savedHeic.path.endsWith(".png")).toBe(true);
  expect(new Uint8Array(fs.readFileSync(savedHeic.path))).toEqual(TINY_PNG);

  await expect(saveTerminalImage({ bytes: new Uint8Array(0), dataDir })).rejects.toMatchObject({ status: 400 });
  await expect(saveTerminalImage({ bytes: new TextEncoder().encode("plain text payload"), dataDir })).rejects.toMatchObject({ status: 400 });
  await expect(saveTerminalImage({ bytes: TINY_PNG, dataDir, maxBytes: 10 })).rejects.toBeInstanceOf(TerminalImageError);
  await expect(saveTerminalImage({ bytes: TINY_PNG, dataDir, maxBytes: 10 })).rejects.toMatchObject({ status: 413 });

  const relativeDataDir = path.relative(process.cwd(), dataDir);
  expect(path.isAbsolute(relativeDataDir)).toBe(false);
  const savedFromRelative = await saveTerminalImage({ bytes: TINY_PNG, dataDir: relativeDataDir, now });
  expect(path.isAbsolute(savedFromRelative.path)).toBe(true);
  expect(savedFromRelative.path.startsWith(terminalImagesDir(dataDir))).toBe(true);
  expect(fs.existsSync(savedFromRelative.path)).toBe(true);
});

test("sweepTerminalImages deletes expired files while keeping recent files and subdirectories", () => {
  const dataDir = tempDir("md-terminal-images-sweep-");
  const dir = terminalImagesDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date("2026-12-18T12:00:00Z");
  const oldFile = path.join(dir, "old.png");
  const freshFile = path.join(dir, "fresh.png");
  const nestedDir = path.join(dir, "subdir");
  fs.writeFileSync(oldFile, TINY_PNG);
  fs.writeFileSync(freshFile, TINY_PNG);
  fs.mkdirSync(nestedDir);

  const oldSec = (now.getTime() - TERMINAL_IMAGE_TTL_MS - 60_000) / 1000;
  const freshSec = (now.getTime() - 60_000) / 1000;
  fs.utimesSync(oldFile, oldSec, oldSec);
  fs.utimesSync(freshFile, freshSec, freshSec);

  expect(sweepTerminalImages({ dir, now })).toEqual({ deleted: 1 });
  expect(fs.existsSync(oldFile)).toBe(false);
  expect(fs.existsSync(freshFile)).toBe(true);
  expect(fs.existsSync(nestedDir)).toBe(true);
});

test("POST /api/terminals/images saves valid images and rejects invalid or oversized requests", async () => {
  const dataDir = tempDir("md-terminal-images-route-");
  const app = new Hono();
  mountTerminalRoutes(app, {
    sessions: stub<SessionService>({}),
    pins: stub<TerminalPinStore>({}),
    sse: { emit: () => {} },
    tmuxClient: stub<TmuxClient>({}),
    dataDir,
    getRawState: () => null,
    openShell: async () => ({ paneId: "%1", pid: 1 }),
    refreshState: async () => {}
  });

  const okRes = await app.request(API_ROUTES.terminalImages, {
    method: "POST",
    headers: { "content-type": "image/png" },
    body: TINY_PNG
  });
  expect(okRes.status).toBe(200);
  const okBody = await okRes.json() as { path: string; mediaType: string; sizeBytes: number };
  expect(okBody.mediaType).toBe("image/png");
  expect(okBody.sizeBytes).toBe(TINY_PNG.byteLength);
  expect(fs.existsSync(okBody.path)).toBe(true);

  const badRes = await app.request(API_ROUTES.terminalImages, {
    method: "POST",
    headers: { "content-type": "image/png" },
    body: "spoofed non-image body"
  });
  expect(badRes.status).toBe(400);

  const tooBigRes = await app.request(API_ROUTES.terminalImages, {
    method: "POST",
    headers: {
      "content-type": "image/png",
      "content-length": String(TERMINAL_IMAGE_MAX_BYTES + 1)
    },
    body: TINY_PNG
  });
  expect(tooBigRes.status).toBe(413);
});
