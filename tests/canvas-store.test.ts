import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { CanvasStore } from "../src/server/modules/canvas/canvas-store.js";
import { freshAgentEnv } from "./helpers/fixtures.js";

function designEnv(prefix: string) {
  const env = freshAgentEnv(prefix);
  const canvasStore = new CanvasStore(env.store.db, env.dir);
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const canvas = canvasStore.create({ title: "Draft", scope: "manager", scopeId: null, threadId: thread.id, kind: "design" });
  const folder = path.dirname(canvas.filePath!);
  const write = (name: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    fs.writeFileSync(path.join(folder, name), text, "utf8");
  };
  return { ...env, canvasStore, canvas, folder, write };
}

test("a design without a title keeps its create title, and index warnings come back", () => {
  const env = designEnv("md-design-warn-");
  env.write("canvas.json", JSON.stringify({ boards: { "Main.html": { x: 0, y: 0, w: 20, h: 844 } } }));
  env.write("Main.html", "<p>x</p>");
  const published = env.canvasStore.publishSource(env.canvas.id);
  expect(published.canvas!.title).toBe("Draft");
  expect(published.warnings).toEqual(['"Main.html" is 20×844: an artboard\'s w and h are 40–8000 px.']);
});

test("a design publish is refused for a missing index, a missing artboard, or over 16 MB in total", () => {
  const env = designEnv("md-design-refuse-");
  expect(env.canvasStore.publishSource(env.canvas.id).error).toMatch(/^No canvas\.json yet: write the index at /);
  env.write("canvas.json", JSON.stringify({ boards: { "Main.html": { x: 0, y: 0, w: 390, h: 844 }, "Two.html": { x: 470, y: 0, w: 390, h: 844 } } }));
  env.write("Main.html", "<p>x</p>");
  expect(env.canvasStore.publishSource(env.canvas.id).error).toBe('"Two.html" is listed in canvas.json but not found next to it.');
  env.write("Two.html", "");
  // Sized on disk before reading: sparse files make this fast.
  fs.truncateSync(path.join(env.folder, "Main.html"), 9 * 1024 * 1024);
  fs.truncateSync(path.join(env.folder, "Two.html"), 9 * 1024 * 1024);
  expect(env.canvasStore.publishSource(env.canvas.id).error).toMatch(/^The design is 18\.0 MB across canvas\.json and its artboards, over the 16 MB limit\./);
  expect(env.canvasStore.getById(env.canvas.id)!.contentRevision).toBe(0);
});

test("an artboard or canvas.json that is not a regular file is refused before it is read", () => {
  // A folder stands in for a named pipe, which a read would block on.
  const env = designEnv("md-design-not-a-file-");
  env.write("canvas.json", JSON.stringify({ boards: { "Main.html": { x: 0, y: 0, w: 390, h: 844 } } }));
  fs.mkdirSync(path.join(env.folder, "Main.html"));
  expect(env.canvasStore.publishSource(env.canvas.id).error).toBe('"Main.html" is not a file.');
  fs.rmSync(path.join(env.folder, "canvas.json"));
  fs.mkdirSync(path.join(env.folder, "canvas.json"));
  expect(env.canvasStore.publishSource(env.canvas.id).error).toBe("canvas.json is not a file.");
});

test("a canvas.json that is a symlink out of the canvas folder is refused before it is read", () => {
  const env = designEnv("md-design-index-symlink-");
  const outside = fs.mkdtempSync(path.join(path.dirname(env.folder), "outside-"));
  try {
    fs.writeFileSync(path.join(outside, "canvas.json"), JSON.stringify({ title: "Not yours", boards: { "Main.html": { x: 0, y: 0, w: 390, h: 844 } } }), "utf8");
    env.write("Main.html", "<main>Cart</main>");
    fs.symlinkSync(path.join(outside, "canvas.json"), path.join(env.folder, "canvas.json"));
    const before = env.canvasStore.getById(env.canvas.id)!;
    expect(env.canvasStore.publishSource(env.canvas.id).error).toBe("canvas.json is outside the canvas folder.");
    const after = env.canvasStore.getById(env.canvas.id)!;
    expect(after.title).toBe(before.title);
    expect(after.contentRevision).toBe(before.contentRevision);
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("an artboard reached through a symlink out of the canvas folder is refused", () => {
  const env = designEnv("md-design-symlink-");
  const outside = fs.mkdtempSync(path.join(path.dirname(env.folder), "outside-"));
  try {
    fs.writeFileSync(path.join(outside, "secret.html"), "<p>not yours</p>", "utf8");
    env.write("canvas.json", JSON.stringify({ boards: { "Main.html": { x: 0, y: 0, w: 390, h: 844 } } }));
    fs.symlinkSync(path.join(outside, "secret.html"), path.join(env.folder, "Main.html"));
    expect(env.canvasStore.publishSource(env.canvas.id).error).toBe('"Main.html" is outside the canvas folder.');
    fs.rmSync(path.join(env.folder, "Main.html"));
    env.write("canvas.json", JSON.stringify({ boards: { "linked/Main.html": { x: 0, y: 0, w: 390, h: 844 } } }));
    fs.writeFileSync(path.join(outside, "Main.html"), "<p>not yours</p>", "utf8");
    fs.symlinkSync(outside, path.join(env.folder, "linked"));
    expect(env.canvasStore.publishSource(env.canvas.id).error).toBe('"linked/Main.html" is outside the canvas folder.');
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
