import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { useSnapshotStore, type Snapshot } from "../src/client/store/snapshot";
import { selectTerminalPane } from "../src/client/routes/terminal/terminal-helpers";
import { SnapshotStreamEncoder } from "../src/server/modules/sse/snapshot-stream-encoder";
import { WorkspaceSnapshotDecoder } from "../src/shared/workspace-snapshot";
import { workspaceSnapshot } from "./helpers/workspace-snapshot";
import { runCleanups } from "./helpers/cleanup.js";
import { mountAsync, type Mounted } from "./helpers/mount.js";

const original = useSnapshotStore.getState();
let view: Mounted | null = null;
let host: HTMLElement;
beforeEach(() => {
  useSnapshotStore.setState({ ...original, snapshot: null }, true);
});
afterEach(() => {
  // Unmount before the snapshot store is put back under the tree.
  runCleanups();
  view = null;
  useSnapshotStore.setState(original, true);
});
/** The first call in a test mounts; later ones render into the same root. */
async function render(node: ReactNode) {
  if (view) {
    view.rerender(node);
    return;
  }
  view = await mountAsync(node);
  host = view.host;
}

function stream() {
  const snapshot = workspaceSnapshot();
  const encoder = new SnapshotStreamEncoder();
  const decoder = new WorkspaceSnapshotDecoder();
  return {
    snapshot,
    async send() {
      const frame = encoder.encode(snapshot);
      const data = JSON.parse(frame.data);
      const decoded = frame.event === "snapshotFull" ? decoder.full(data) : decoder.patch(data);
      // Through the store's own stream path, as the app receives a frame.
      await act(async () => { useSnapshotStore.getState().applySseSnapshot(decoded as Snapshot, frame.event === "snapshotFull"); });
      return frame.event;
    }
  };
}

test("Terminal subscriptions distinguish loading from missing and reselect on navigation", async () => {
  const s = stream();
  function Terminal({ name = "worker-0", id = "%0", standalone = false }) {
    const pane = useSnapshotStore(useShallow((state) => standalone
      ? null : selectTerminalPane(state.snapshot, "alpha", name, id)));
    return <output>{pane === undefined ? "loading" : pane === null ? "missing" : pane.paneId}</output>;
  }
  await render(<Terminal />);
  expect(host.textContent).toBe("loading");
  await s.send();
  expect(host.textContent).toBe("%0");
  const panes = s.snapshot.sessions[0]!.windows[0]!.panes as Array<Record<string, unknown>>;
  const pane = panes.shift()!;
  await s.send();
  expect(host.textContent).toBe("missing");
  panes.push(pane);
  await s.send();
  expect(host.textContent).toBe("%0");
  await render(<Terminal name="worker-1" id="%1" />);
  expect(host.textContent).toBe("%1");
  await render(<Terminal standalone />);
  expect(host.textContent).toBe("missing");
  await act(async () => { useSnapshotStore.setState({ snapshot: null }); });
  expect(host.textContent).toBe("missing");
  await render(<Terminal />);
  expect(host.textContent).toBe("loading");
});
