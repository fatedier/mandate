import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { decodeVectorBlob, encodeVectorBlob } from "../src/server/modules/memory/local-provider-helpers.js";
import { VectorCache } from "../src/server/modules/memory/vector-cache.js";
/**
 * `memory_entries` is here because the cache joins it: the two sides it keeps
 * are decided by the entry's status, not by anything in the embeddings table.
 * Only the two columns that join and filter are declared — the real schema
 * carries an FTS table and a dozen more columns, none of which this reads.
 * The revision index is the real one: the cache reads its stamps through it by name.
 */
function freshDb(): Database {
  const db = new Database(":memory:");
  db.exec(`
    create table memory_embeddings (
      entry_id    text not null,
      model       text not null,
      vector_blob blob not null,
      revision    integer not null default 0,
      primary key (entry_id, model)
    );
    create index idx_memory_embeddings_revision on memory_embeddings(model, entry_id, revision);
    create table memory_entries (
      id     text primary key,
      status text not null
    );
  `);
  return db;
}

function put(
  db: Database,
  entryId: string,
  model: string,
  vector: number[],
  revision: number,
  status = "available"
) {
  db.prepare(
    "insert into memory_entries (id, status) values (?, ?) on conflict(id) do update set status = excluded.status"
  ).run(entryId, status);
  db.prepare(
    `insert into memory_embeddings (entry_id, model, vector_blob, revision)
     values (?, ?, ?, ?)
     on conflict(entry_id, model) do update set
       vector_blob = excluded.vector_blob, revision = excluded.revision`
  ).run(entryId, model, encodeVectorBlob(vector), revision);
}

const M = "test-model";

test("rows that will not parse do not keep warming going", async () => {
  const db = freshDb();
  put(db, "e0", M, [1, 0], 0);
  for (const id of ["e1", "e2", "e3"]) {
    db.prepare("insert into memory_entries (id, status) values (?, 'available')").run(id);
    db.prepare("insert into memory_embeddings (entry_id, model, vector_blob, revision) values (?, ?, ?, 0)").run(id, M, new Uint8Array(0));
  }
  const cache = new VectorCache(db);
  let pauses = 0;
  await cache.warm(M, { batch: 1, pause: async () => { pauses++; } });
  expect(pauses).toBeLessThanOrEqual(4);
  expect([...cache.load(M).keys()]).toEqual(["e0"]);
});

test("encodeVectorBlob / decodeVectorBlob round-trip and reject invalid payloads", () => {
  const blob = encodeVectorBlob([1, -0.5, 0.25, 2]);
  expect(blob).toBeInstanceOf(Uint8Array);
  expect(blob!.byteLength).toBe(16);
  const decoded = decodeVectorBlob(blob);
  expect(decoded).toBeInstanceOf(Float32Array);
  expect(Array.from(decoded!)).toEqual([1, -0.5, 0.25, 2]);

  // Empty, misaligned, non-Uint8Array, and non-finite inputs are rejected.
  expect(encodeVectorBlob([])).toBeNull();
  expect(encodeVectorBlob([1, Number.NaN])).toBeNull();
  expect(encodeVectorBlob([1, 1e300])).toBeNull();
  expect(decodeVectorBlob(new Uint8Array(0))).toBeNull();
  expect(decodeVectorBlob(new Uint8Array(3))).toBeNull();
  expect(decodeVectorBlob("not a blob")).toBeNull();
  const nanBuf = new Uint8Array(new Float32Array([1, Number.NaN]).buffer);
  expect(decodeVectorBlob(nanBuf)).toBeNull();
});
