import { expect, test } from "bun:test";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { PageStore } from "../src/server/modules/page/page-store.js";

let env: StoresEnv | null = null;

function store(): PageStore {
  env = freshStoresEnv("md-page-store-");
  return new PageStore(env.store.db);
}

test("writes still running when Mandate starts are failed, and named", () => {
  const pages = store();
  pages.startWrite("task_a", "One");
  pages.startWrite("task_b", "Two");
  pages.finishWrite("task_b", { status: "unchanged", revision: null, error: null });
  expect(pages.markRunningWritesFailed("Mandate restarted")).toEqual(["task_a"]);
  expect(pages.state().write).toMatchObject({ taskId: "task_b", status: "unchanged" });
  const row = env!.store.db.prepare("select status, error from agent_page_writes where task_id = 'task_a'").get();
  expect(row).toEqual({ status: "failed", error: "Mandate restarted" });
});
