import { expect, test } from "bun:test";
import { freshStoresEnv } from "./helpers/fixtures.js";

const tempStore = () => freshStoresEnv("md-test-");

test("ProjectsStore: getActiveByTmuxSessionName resolves by session name", () => {
  const { projects } = tempStore();
  const id = projects.insert({
    name: "Local",
    workingDir: "/srv/app",
    isGit: false,
    gitRemote: null,
    tmuxSessionName: "md-local",
    ownership: "app"
  });
  const row = projects.getActiveByTmuxSessionName("md-local");
  expect(row?.id).toBe(id);
  expect(projects.getActiveByTmuxSessionName("missing")).toBe(null);
});

test("ProjectsStore: archive sets archivedAt and getById still returns the row", () => {
  const { projects } = tempStore();
  const id = projects.insert({ name: "X", workingDir: "/x", isGit: false, gitRemote: null, tmuxSessionName: "md-x", ownership: "app" });
  projects.archive(id);
  const row = projects.getById(id);
  expect(row).toBeTruthy();
  expect(row!.archivedAt).toBeTruthy();
});
