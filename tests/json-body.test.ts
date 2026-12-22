import { expect, test } from "bun:test";
import { Hono } from "hono";
import { analysisModule } from "../src/server/modules/analysis/module.js";
import { buildProjectsTestApp } from "./helpers/test-app.js";
import { freshProjectEnv } from "./helpers/fixtures.js";
import { stub } from "./helpers/typed.js";

const post = (app: Hono, path: string, body: string) =>
  app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body });

test("a route answers a body that is not JSON with its own 400", async () => {
  // The two envelopes routes use: `{ error }` and `{ ok: false, error }`.
  const env = freshProjectEnv("md-json-body-");
  const projects = buildProjectsTestApp({
    projects: env.projects, workers: env.workers, tmuxClient: env.tmux.client, broadcast: () => {}
  });
  const res = await post(projects, "/api/projects", "{ not json");
  expect([res.status, await res.json()]).toEqual([400, { error: "invalid JSON" }]);

  const windows = new Hono();
  analysisModule.mountRoutes!(windows, stub<Parameters<NonNullable<typeof analysisModule.mountRoutes>>[1]>({}));
  const inspect = await post(windows, "/api/windows/inspect", "{ not json");
  expect([inspect.status, await inspect.json()]).toEqual([400, { ok: false, error: "invalid JSON" }]);
});
