import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createAppStores } from "../src/server/app/stores.js";
import { withTempDataDir } from "./helpers/fixtures.js";
import { tempDir } from "./helpers/temp.js";

test("the database lives in the data dir, whatever MANDATE_DB_DIR says", () => {
  const data = withTempDataDir();
  const elsewhere = tempDir("md-db-elsewhere-");
  const before = process.env.MANDATE_DB_DIR;
  process.env.MANDATE_DB_DIR = elsewhere;
  try {
    const stores = createAppStores();
    try {
      expect(stores.dbDir).toBe(data.dataDir);
      expect([fs.existsSync(path.join(data.dataDir, "mandate.db")), fs.existsSync(path.join(elsewhere, "mandate.db"))]).toEqual([true, false]);
    } finally {
      stores.store.db.close();
    }
  } finally {
    if (before === undefined) delete process.env.MANDATE_DB_DIR;
    else process.env.MANDATE_DB_DIR = before;
    data.restore();
  }
});

test("narrow state and lookup tables use WITHOUT ROWID and schema passes foreign_key_check", () => {
  const data = withTempDataDir();
  try {
    const stores = createAppStores();
    try {
      const db = stores.store.db;
      const expectedWithoutRowid = [
        "activity_slice_changes",
        "agent_acp_sessions",
        "agent_cache_seal_state",
        "agent_duty_sidebar",
        "agent_duty_threads",
        "agent_idle_compaction_clocks",
        "agent_message_search_skipped",
        "agent_message_search_words_state",
        "agent_message_seq_floors",
        "agent_message_versions",
        "agent_page_files",
        "agent_page_source_health",
        "agent_page_update_runs",
        "agent_page_version_files",
        "learned_skill_actions",
        "manager_stop_checks",
        "personal_direct_chats",
        "pricing_seen",
        "secrets",
        "skill_review_marks",
        "task_board_state",
        "tool_review_streaks",
        "worker_record_words_state"
      ];
      for (const table of expectedWithoutRowid) {
        const row = db.prepare("select sql from sqlite_master where type = 'table' and name = ?").get(table) as { sql: string } | null;
        expect(row?.sql.toLowerCase()).toContain("without rowid");
      }
      const llmCols = (db.prepare("pragma table_info(llm_calls)").all() as Array<{ name: string }>).map((c) => c.name);
      for (const retired of ["total_tokens", "request_json", "response_json", "output_json", "request_hash", "response_hash"]) {
        expect(llmCols).not.toContain(retired);
      }
      expect(db.prepare("pragma foreign_key_check").all()).toEqual([]);
    } finally {
      stores.store.db.close();
    }
  } finally {
    data.restore();
  }
});
