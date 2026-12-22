import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import {
  SECRET_FOR_MAX_CHARS, SECRET_NAME_ERROR, SECRET_VALUE_MAX_BYTES,
  isSecretName, normalizeSecretValue, type SecretDto, type SecretsDto
} from "../../../shared/secrets.js";

/** A change the caller asked for and cannot have: its words are the user's to read. */
export class SecretRefusal extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409) {
    super(message);
  }
}

/** The directory as an agent's command names it: under the home directory, from `~`. */
export function shownDir(dir: string): string {
  const home = os.homedir();
  return dir === home ? "~" : dir.startsWith(`${home}/`) ? `~${dir.slice(home.length)}` : dir;
}

/** The user's secrets: each a file in `dir` (0700) holding only its value
 *  (0600), written whole to a file of its own and renamed into place, so a
 *  command reading it never sees half a value; what it is for, in the
 *  database. A file put there by hand is a secret too, with nothing said of
 *  what it is for. */
export class SecretStore {
  constructor(private readonly deps: { db: Database; dir: string }) {}

  get dir(): string {
    return this.deps.dir;
  }

  /** Where agents read a secret. */
  pathOf(name: string): string {
    return `${shownDir(this.deps.dir)}/${name}`;
  }

  list(): SecretsDto {
    const purposes = new Map((this.deps.db.prepare(`select name, purpose from secrets`).all() as Array<{ name: string; purpose: string }>)
      .map((row) => [row.name, row.purpose]));
    const secrets = this.files().map((file): SecretDto => ({
      name: file.name, for: purposes.get(file.name) ?? "", path: this.pathOf(file.name), updatedAt: file.updatedAt
    }));
    return { dir: shownDir(this.deps.dir), secrets };
  }

  /** The kept secret of this name, or of one the file system takes for it
   *  (`Dev-Key` for `dev-key` on a disk that ignores case). */
  get(name: string): SecretDto | null {
    const secrets = this.list().secrets;
    const folded = name.toLowerCase();
    return secrets.find((s) => s.name === name) ?? secrets.find((s) => s.name.toLowerCase() === folded) ?? null;
  }

  /** Reads the raw value of a stored secret for server-side wiring (e.g. injecting
   *  credentials into SettingsService without exposing the value to LLM context). */
  readValue(requested: string): string | null {
    if (!isSecretName(requested)) return null;
    const kept = this.get(requested);
    if (!kept) return null;
    try {
      const value = normalizeSecretValue(fs.readFileSync(path.join(this.deps.dir, kept.name), "utf8"));
      return value.length > 0 ? value : null;
    } catch {
      return null;
    }
  }

  /** Writes a secret: a new one needs its value; a kept one may change its
   *  value, what it is for, or both. `create`: refused when one of the name
   *  is kept. */
  put(requested: string, input: { value?: string; for?: string }, opts: { create?: boolean } = {}): { replaced: boolean; name: string } {
    if (!isSecretName(requested)) throw new SecretRefusal(SECRET_NAME_ERROR, 400);
    const kept = this.get(requested);
    const exists = kept !== null;
    // One file per name the disk tells apart: a kept one keeps its own.
    const name = kept?.name ?? requested;
    if (opts.create && exists) throw new SecretRefusal("A secret with this name exists. Replace it from its row.", 409);
    const value = input.value === undefined ? undefined : normalizeSecretValue(input.value);
    if (value !== undefined && value.length === 0) throw new SecretRefusal("A secret needs a value.", 400);
    if (value === undefined && !exists) throw new SecretRefusal("A secret needs a value.", 400);
    if (value !== undefined && Buffer.byteLength(value, "utf8") > SECRET_VALUE_MAX_BYTES) {
      throw new SecretRefusal(`A value is at most ${SECRET_VALUE_MAX_BYTES / 1024} KiB.`, 400);
    }
    const purpose = input.for?.replace(/\s+/g, " ").trim();
    if (purpose !== undefined && purpose.length > SECRET_FOR_MAX_CHARS) throw new SecretRefusal(`"For" is at most ${SECRET_FOR_MAX_CHARS} characters.`, 400);
    if (value !== undefined) this.writeFile(name, value);
    const now = new Date().toISOString();
    this.deps.db.prepare(
      `insert into secrets (name, purpose, created_at, updated_at) values (?1, coalesce(?2, ''), ?3, ?3)
       on conflict(name) do update set purpose = coalesce(?2, purpose), updated_at = ?3`
    ).run(name, purpose ?? null, now);
    return { replaced: exists && value !== undefined, name };
  }

  remove(requested: string): void {
    const kept = isSecretName(requested) ? this.get(requested) : null;
    if (!kept) throw new SecretRefusal(`No secret named ${requested}.`, 404);
    fs.rmSync(path.join(this.deps.dir, kept.name), { force: true });
    this.deps.db.prepare(`delete from secrets where name = ?`).run(kept.name);
  }

  private files(): Array<{ name: string; updatedAt: string }> {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.deps.dir, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((entry) => entry.isFile() && isSecretName(entry.name))
      .flatMap((entry) => {
        try {
          return [{ name: entry.name, updatedAt: fs.statSync(path.join(this.deps.dir, entry.name)).mtime.toISOString() }];
        } catch {
          return [];
        }
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private writeFile(name: string, value: string): void {
    const dir = this.deps.dir;
    fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // A directory made before, or by hand, may be open to others.
    fs.chmodSync(path.dirname(dir), 0o700);
    fs.chmodSync(dir, 0o700);
    const temp = path.join(dir, `.${name}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      fs.writeFileSync(temp, value, { encoding: "utf8", mode: 0o600, flag: "wx" });
      fs.renameSync(temp, path.join(dir, name));
    } catch (err) {
      fs.rmSync(temp, { force: true });
      throw err;
    }
  }
}
