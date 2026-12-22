import type { Database } from "bun:sqlite";
import { normalizeProviderDisplayName, providerDisplayNameKey } from "../../../shared/settings.js";
import { isValidProviderName, normalizeProviderType } from "../../config/normalizers.js";
import type { ProviderConfig } from "../../config/types.js";
import { newId } from "../../platform/ids.js";
import { nowIso } from "../../platform/time/time.js";
import { PROVIDERS_MANAGED_SECTION } from "./app-settings-store.js";

/** Provider connection & model payload stored in `model_providers.config_json`. */
export type StoredProviderConfig = Omit<ProviderConfig, "name" | "type">;

export interface StoredProviderRow {
  id: string;
  name: string;
  type: string;
  config: StoredProviderConfig;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export class ProviderNameConflictError extends Error {
  readonly code = "provider_name_conflict";
  constructor(name: string) {
    super(`A provider named "${name}" already exists.`);
    this.name = "ProviderNameConflictError";
  }
}

export class ProviderNotFoundError extends Error {
  readonly code = "provider_not_found";
  constructor(id: string) {
    super(`Provider not found: ${id}`);
    this.name = "ProviderNotFoundError";
  }
}

interface RawProviderRow {
  id: string;
  name: string;
  type: string;
  config_json: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

const PROVIDER_COLUMNS = "id, name, type, config_json, sort_order, created_at, updated_at";

function parseStoredConfig(raw: string): StoredProviderConfig {
  try {
    const parsed = JSON.parse(raw) as Partial<StoredProviderConfig> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { baseURL: "", apiKey: "", models: [] };
    }
    return {
      baseURL: typeof parsed.baseURL === "string" ? parsed.baseURL : "",
      apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey : "",
      models: Array.isArray(parsed.models) ? parsed.models : [],
      ...(typeof parsed.proxy === "string" && parsed.proxy ? { proxy: parsed.proxy } : {}),
      ...(parsed.organizationId !== undefined ? { organizationId: parsed.organizationId } : {}),
      ...(parsed.serviceTier !== undefined ? { serviceTier: parsed.serviceTier } : {}),
      ...(parsed.billing !== undefined ? { billing: parsed.billing } : {}),
      ...(parsed.acp !== undefined ? { acp: parsed.acp } : {}),
      ...(typeof parsed.quotaPauseBelowPercent === "number"
        ? { quotaPauseBelowPercent: parsed.quotaPauseBelowPercent }
        : {})
    };
  } catch {
    return { baseURL: "", apiKey: "", models: [] };
  }
}

function toStoredRow(row: RawProviderRow): StoredProviderRow {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    config: parseStoredConfig(row.config_json),
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function assertDisplayName(value: unknown): string {
  const name = normalizeProviderDisplayName(value);
  if (!name) throw new Error("Provider name must be a single line of 1-60 characters.");
  return name;
}

function assertProviderType(value: unknown): string {
  const type = normalizeProviderType(value);
  if (!type) throw new Error(`Invalid provider type: ${String(value)}`);
  return type;
}

function assertProviderId(value: string): string {
  const id = value.trim();
  if (!id || !isValidProviderName(id)) throw new Error(`Invalid provider id: ${value}`);
  return id;
}

function isUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /UNIQUE constraint failed/i.test(error.message);
}

/** SQLite persistence for `model_providers`: immutable `prv_` primary keys with
 *  case-insensitively unique mutable display names. */
export class ProviderStore {
  constructor(private readonly db: Database) {}

  list(): StoredProviderRow[] {
    const rows = this.db.prepare(`
      select ${PROVIDER_COLUMNS}
      from model_providers
      order by sort_order asc, created_at asc, id asc
    `).all() as RawProviderRow[];
    return rows.map(toStoredRow);
  }

  count(): number {
    const row = this.db.prepare("select count(*) as n from model_providers").get() as { n: number };
    return row.n;
  }

  getById(id: string): StoredProviderRow | null {
    const row = this.db.prepare(`
      select ${PROVIDER_COLUMNS}
      from model_providers
      where id = ?
    `).get(id) as RawProviderRow | undefined;
    return row ? toStoredRow(row) : null;
  }

  getByName(name: string): StoredProviderRow | null {
    const normalized = normalizeProviderDisplayName(name);
    if (!normalized) return null;
    const row = this.db.prepare(`
      select ${PROVIDER_COLUMNS}
      from model_providers
      where name_key = ?
      limit 1
    `).get(providerDisplayNameKey(normalized)) as RawProviderRow | undefined;
    return row ? toStoredRow(row) : null;
  }

  create(input: {
    id?: string;
    name: string;
    type: string;
    config: StoredProviderConfig;
    sortOrder?: number;
  }): StoredProviderRow {
    const id = input.id !== undefined ? assertProviderId(input.id) : newId("prv");
    const name = assertDisplayName(input.name);
    const nameKey = providerDisplayNameKey(name);
    const type = assertProviderType(input.type);
    const now = nowIso();
    const insert = () => {
      const sortOrder = input.sortOrder ?? (
        (this.db.prepare("select coalesce(max(sort_order), -1) + 1 as next from model_providers").get() as { next: number }).next
      );
      try {
        this.db.prepare(`
          insert into model_providers (id, name, name_key, type, config_json, sort_order, created_at, updated_at)
          values (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, name, nameKey, type, JSON.stringify(input.config), sortOrder, now, now);
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          // Distinguish duplicate display name from duplicate explicit id.
          if (this.getByName(name)) throw new ProviderNameConflictError(name);
        }
        throw error;
      }
      // Once SQLite creates a provider, keep SQLite authoritative even if all
      // providers are later deleted (never resurrect stale config.json entries).
      this.db.prepare(`
        insert into app_settings (section, value_json, updated_at)
        values (?, ?, ?)
        on conflict (section) do nothing
      `).run(PROVIDERS_MANAGED_SECTION, JSON.stringify({ enabled: true }), now);
      return this.getById(id)!;
    };
    return this.db.inTransaction ? insert() : this.db.transaction(insert).immediate();
  }

  update(
    id: string,
    patch: {
      name?: string;
      type?: string;
      config?: StoredProviderConfig;
      sortOrder?: number;
    }
  ): StoredProviderRow {
    const run = () => {
      const existing = this.getById(id);
      if (!existing) throw new ProviderNotFoundError(id);
      const name = patch.name !== undefined ? assertDisplayName(patch.name) : existing.name;
      const nameKey = providerDisplayNameKey(name);
      const type = patch.type !== undefined ? assertProviderType(patch.type) : existing.type;
      const config = patch.config !== undefined ? patch.config : existing.config;
      const sortOrder = patch.sortOrder !== undefined ? patch.sortOrder : existing.sortOrder;
      const now = nowIso();
      try {
        this.db.prepare(`
          update model_providers
          set name = ?, name_key = ?, type = ?, config_json = ?, sort_order = ?, updated_at = ?
          where id = ?
        `).run(name, nameKey, type, JSON.stringify(config), sortOrder, now, id);
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          throw new ProviderNameConflictError(name);
        }
        throw error;
      }
      return this.getById(id)!;
    };
    return this.db.inTransaction ? run() : this.db.transaction(run).immediate();
  }

  rename(id: string, name: string): StoredProviderRow {
    return this.update(id, { name });
  }

  delete(id: string): boolean {
    return this.db.prepare("delete from model_providers where id = ?").run(id).changes > 0;
  }

  /** Sets the display order to `ids`, which must name every stored provider
   *  exactly once. Leaves `updated_at` alone: the order is not the provider's
   *  own settings. */
  reorder(ids: readonly string[]): void {
    const run = () => {
      const existing = new Set(this.list().map((row) => row.id));
      const given = new Set(ids);
      if (given.size !== ids.length) throw new Error("Provider order lists a provider twice.");
      if (given.size !== existing.size || ids.some((id) => !existing.has(id))) {
        throw new Error("Provider order must list every provider exactly once.");
      }
      const update = this.db.prepare("update model_providers set sort_order = ? where id = ?");
      ids.forEach((id, index) => update.run(index, id));
    };
    if (this.db.inTransaction) run();
    else this.db.transaction(run).immediate();
  }

  /** Returns all stored provider IDs in `sort_order` order, preserving order
   *  even for numeric legacy IDs that JS objects sort numerically. */
  orderedIds(): string[] {
    return this.list().map((row) => row.id);
  }

  /** Projects all stored providers into the `Config["models"]["providers"]` map
   *  in `sort_order` order, with each entry carrying its mutable display `name`. */
  toConfigRecord(): Record<string, ProviderConfig> {
    const out: Record<string, ProviderConfig> = {};
    for (const row of this.list()) {
      out[row.id] = {
        name: row.name,
        type: row.type,
        ...row.config
      };
    }
    return out;
  }

  /** Fast `providerId -> displayName` lookup without parsing `config_json`. */
  displayNameMap(): Map<string, string> {
    const rows = this.db.prepare("select id, name from model_providers").all() as Array<{ id: string; name: string }>;
    return new Map(rows.map((row) => [row.id, row.name]));
  }
}
