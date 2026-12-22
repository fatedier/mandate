import type { Database } from "bun:sqlite";
import { isJsonObject, type JsonObject } from "../../config/normalizers.js";
import type { ProviderConfig } from "../../config/types.js";
import { nowIso } from "../../platform/time/time.js";

/** Application configuration sections persisted in SQLite `app_settings`.
 *  Bootstrap / ops fields (`server`, `runtime`) stay in optional `config.json`
 *  and CLI flags. */
export const APP_SETTINGS_SECTIONS = [
  "models_default",
  "models_prices",
  "agent",
  "memory",
  "voice",
  "web_search",
  "notifications",
  "retention",
  "schedules",
  "skills"
] as const;

export type AppSettingsSection = (typeof APP_SETTINGS_SECTIONS)[number];

/** Marker row persisted in `app_settings` once SQLite owns `model_providers`
 *  so deleting the last provider never resurrects stale entries from config.json. */
export const PROVIDERS_MANAGED_SECTION = "providers_managed";

/** UI preference row persisted in `app_settings` for model picker pins.
 *  Intentionally outside `APP_SETTINGS_SECTIONS` so it stays out of `config.json`
 *  and does not trigger config reload. */
export const PINNED_MODELS_SECTION = "pinned_models";

export const MAX_PINNED_MODELS = 200;

function parsePinnedRefs(raw: string): string[] {
  const parsed = parseSectionJson(raw);
  const refs = parsed?.refs;
  if (!Array.isArray(refs)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of refs) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

const SECTION_SET: ReadonlySet<string> = new Set(APP_SETTINGS_SECTIONS);

function parseSectionJson(raw: string): JsonObject | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** SQLite persistence for `app_settings`: one JSON document per application
 *  configuration section, assembled with `ProviderStore` into the runtime
 *  `Config` overlay. */
export class AppSettingsStore {
  constructor(private readonly db: Database) {}

  getSection(section: AppSettingsSection): JsonObject | null {
    const row = this.db.prepare(
      "select value_json from app_settings where section = ?"
    ).get(section) as { value_json: string } | undefined;
    return row ? parseSectionJson(row.value_json) : null;
  }

  setSection(section: AppSettingsSection, value: JsonObject): void {
    const now = nowIso();
    this.db.prepare(`
      insert into app_settings (section, value_json, updated_at)
      values (?, ?, ?)
      on conflict (section) do update set value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(section, JSON.stringify(value), now);
  }

  deleteSection(section: AppSettingsSection): boolean {
    return this.db.prepare("delete from app_settings where section = ?").run(section).changes > 0;
  }

  getAll(): Partial<Record<AppSettingsSection, JsonObject>> {
    const rows = this.db.prepare(
      "select section, value_json from app_settings"
    ).all() as Array<{ section: string; value_json: string }>;
    const out: Partial<Record<AppSettingsSection, JsonObject>> = {};
    for (const row of rows) {
      if (!SECTION_SET.has(row.section)) continue;
      const parsed = parseSectionJson(row.value_json);
      if (parsed) out[row.section as AppSettingsSection] = parsed;
    }
    return out;
  }

  hasAny(): boolean {
    const row = this.db.prepare("select 1 as present from app_settings limit 1").get() as { present: number } | undefined;
    return Boolean(row);
  }

  /** Marks SQLite as the authoritative source for `model_providers`. */
  markProvidersManaged(): void {
    const now = nowIso();
    this.db.prepare(`
      insert into app_settings (section, value_json, updated_at)
      values (?, ?, ?)
      on conflict (section) do update set value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(PROVIDERS_MANAGED_SECTION, JSON.stringify({ enabled: true }), now);
  }

  /** Whether SQLite is authoritative for `model_providers` (persists even after
   *  every provider row is deleted). */
  isProvidersManaged(): boolean {
    const row = this.db.prepare(
      "select value_json from app_settings where section = ?"
    ).get(PROVIDERS_MANAGED_SECTION) as { value_json: string } | undefined;
    if (!row) return false;
    const parsed = parseSectionJson(row.value_json);
    return parsed?.enabled === true;
  }

  /** Reads model picker pinned refs from SQLite. */
  getPinnedModels(): string[] {
    const row = this.db.prepare(
      "select value_json from app_settings where section = ?"
    ).get(PINNED_MODELS_SECTION) as { value_json: string } | undefined;
    return row ? parsePinnedRefs(row.value_json) : [];
  }

  /** Atomically pins or unpins one model ref and returns the updated list. */
  setPinnedModel(ref: string, pinned: boolean): { pinned: string[]; changed: boolean } {
    return this.db.transaction(() => {
      const current = this.getPinnedModels();
      const has = current.includes(ref);
      let next: string[];
      if (pinned) {
        if (has) {
          next = current;
        } else {
          if (current.length >= MAX_PINNED_MODELS) {
            throw new Error(`at most ${MAX_PINNED_MODELS} models can be pinned`);
          }
          next = [...current, ref];
        }
      } else {
        next = has ? current.filter((item) => item !== ref) : current;
      }
      const changed = next.length !== current.length || next.some((v, i) => v !== current[i]);
      if (changed) {
        this.writePinnedModels(next);
      }
      return { pinned: next, changed };
    })();
  }

  /** Atomically replaces pinned model refs. */
  setPinnedModels(refs: readonly string[]): { pinned: string[]; changed: boolean } {
    return this.db.transaction(() => {
      const current = this.getPinnedModels();
      const seen = new Set<string>();
      const next: string[] = [];
      for (const item of refs) {
        const trimmed = item.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        next.push(trimmed);
      }
      if (next.length > MAX_PINNED_MODELS) {
        throw new Error(`at most ${MAX_PINNED_MODELS} models can be pinned`);
      }
      const changed = next.length !== current.length || next.some((v, i) => v !== current[i]);
      if (changed) {
        this.writePinnedModels(next);
      }
      return { pinned: next, changed };
    })();
  }

  private writePinnedModels(refs: readonly string[]): void {
    const now = nowIso();
    this.db.prepare(`
      insert into app_settings (section, value_json, updated_at)
      values (?, ?, ?)
      on conflict (section) do update set value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(PINNED_MODELS_SECTION, JSON.stringify({ refs }), now);
  }

  /** Builds a flat config overlay matching the shape `loadConfig` merges over
   *  `DEFAULT_CONFIG` and file bootstrap settings. */
  toFlatOverlay(providers?: Record<string, ProviderConfig>, providerOrder?: readonly string[]): JsonObject {
    const sections = this.getAll();
    const out: JsonObject = {};

    const models: JsonObject = {};
    if (sections.models_default) models.default = sections.models_default;
    if (sections.models_prices) models.prices = sections.models_prices;
    if (providers !== undefined) {
      models.providers = providers;
      if (providerOrder !== undefined) models.providerOrder = [...providerOrder];
    }
    if (Object.keys(models).length > 0) out.models = models;

    if (sections.agent) out.agent = sections.agent;
    if (sections.memory) out.memory = sections.memory;
    if (sections.voice) out.voice = sections.voice;
    if (sections.web_search) out.webSearch = sections.web_search;
    if (sections.notifications) out.notifications = sections.notifications;
    if (sections.retention) out.retention = sections.retention;
    if (sections.schedules) out.schedules = sections.schedules;
    if (sections.skills) out.skills = sections.skills;

    return out;
  }
}
