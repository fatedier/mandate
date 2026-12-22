import { expect, test } from "bun:test";
import { SnapshotStreamEncoder } from "../src/server/modules/sse/snapshot-stream-encoder.js";
import { WorkspaceSnapshotDecoder } from "../src/shared/workspace-snapshot.js";
import { workspaceSnapshot } from "./helpers/workspace-snapshot.js";

function harness() {
  const encoder = new SnapshotStreamEncoder();
  const decoder = new WorkspaceSnapshotDecoder();
  const send = (snapshot: unknown) => {
    const encoded = encoder.encode(snapshot);
    const payload = JSON.parse(encoded.data);
    const decoded = encoded.event === "snapshotFull" ? decoder.full(payload) : decoder.patch(payload);
    expect(decoded).toEqual(JSON.parse(JSON.stringify(snapshot)));
    return { ...encoded, payload, decoded };
  };
  return { encoder, decoder, send };
}

test("missing baselines, revisions and invalid patches are rejected without corrupting state", () => {
  const h = harness();
  expect(() => h.decoder.patch({ baseRevision: 0, revision: 1 })).toThrow();
  const baseline = workspaceSnapshot();
  h.send(baseline);
  for (const invalid of [
    { baseRevision: 0 }, { revision: 3 }, { sessions: null }, { sessions: [{}] },
    { fields: { sessions: [] } }, { removedFields: ["sessions"] },
    { fields: { clients: [] }, removedFields: ["clients"] },
    { windows: [{ sessionName: "missing", window: { windowId: "@0" } }] },
    { sessions: [{ sessionName: "alpha", windowIds: ["@missing"] }] },
    { sessions: [{ sessionName: "alpha", windowIds: ["@0", "@0"] }] },
    { sessions: [{ sessionName: "alpha", windowIds: [] }, { sessionName: "alpha", windowIds: [] }] },
    { windows: [{ sessionName: "alpha", window: { windowId: "@0" } }, { sessionName: "alpha", window: { windowId: "@0" } }] }
  ]) {
    expect(() => h.decoder.patch({ baseRevision: 1, revision: 2, ...invalid })).toThrow();
  }
  expect(h.decoder.patch({ baseRevision: 1, revision: 2 })).toEqual(baseline);
  expect(() => h.decoder.full({ revision: 2, snapshot: baseline })).toThrow();
  h.decoder.reset();
  expect(h.decoder.full({ revision: 1, snapshot: baseline })).toEqual(baseline);
});
