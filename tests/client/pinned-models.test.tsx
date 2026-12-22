import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { SSE_EVENTS } from "../../src/shared/api-contracts.js";
import { attachSnapshotSseListeners } from "../../src/client/lib/snapshot-sse-listeners.js";
import {
  applyPinnedModelsFromServer, refreshPinnedModelsIfLoaded, resetPinnedModels, usePinnedModels
} from "../../src/client/routes/window/chat/pinned-models.js";
import { mount, settleUntil } from "../helpers/mount.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";

afterEach(() => {
  runCleanups();
  resetPinnedModels();
});

function Probe() {
  const { pinned, togglePin } = usePinnedModels();
  return (
    <div>
      <span data-slot="pins">{[...pinned].join(",")}</span>
      <button type="button" data-pin="a" onClick={() => togglePin("prv_1/model-a")}>A</button>
      <button type="button" data-pin="b" onClick={() => togglePin("prv_2/model-b")}>B</button>
    </div>
  );
}

const shown = (host: HTMLElement) => host.querySelector('[data-slot="pins"]')?.textContent ?? "";

test("SSE pinnedModelsChanged and reconnect refresh sync pins across browsers", async () => {
  let serverPins = ["prv_1/model-a"];
  mockFetch((call) => {
    if (call.url === "/api/settings/pinned-models" && call.method === "GET") {
      return jsonResponse({ ok: true, pinned: serverPins });
    }
    throw new Error(`unexpected fetch: ${call.method} ${call.url}`);
  });

  const m = mount(<Probe />);
  onCleanup(m.unmount);
  await settleUntil(() => shown(m.host) === "prv_1/model-a", "initial load");

  const source = new EventTarget() as EventSource;
  attachSnapshotSseListeners(source, { cancelled: () => false, setConnection: () => {}, onReconnect: () => {} });
  act(() => {
    source.dispatchEvent(new MessageEvent(SSE_EVENTS.pinnedModelsChanged, {
      data: JSON.stringify({ pinned: ["prv_2/model-b"] })
    }));
  });
  expect(shown(m.host)).toBe("prv_2/model-b");

  // Reconnect refresh pulls latest server pins missed while disconnected.
  serverPins = ["prv_1/model-a", "prv_2/model-b"];
  refreshPinnedModelsIfLoaded();
  await settleUntil(() => shown(m.host) === "prv_1/model-a,prv_2/model-b", "reconnect refreshed pins");
});

test("a delayed stale GET cannot overwrite a newer SSE pinnedModelsChanged update", async () => {
  let releaseGet: (() => void) | null = null;
  mockFetch(async (call) => {
    if (call.url === "/api/settings/pinned-models" && call.method === "GET") {
      await new Promise<void>((resolve) => { releaseGet = resolve; });
      return jsonResponse({ ok: true, pinned: [] });
    }
    throw new Error(`unexpected fetch: ${call.method} ${call.url}`);
  });

  const m = mount(<Probe />);
  onCleanup(m.unmount);
  await settleUntil(() => releaseGet !== null, "initial GET started");

  // Newer SSE push arrives while the initial empty GET is still in flight.
  act(() => applyPinnedModelsFromServer(["prv_1/model-a"]));
  expect(shown(m.host)).toBe("prv_1/model-a");

  // Delayed stale empty GET finishes afterward and must be discarded.
  releaseGet!();
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(shown(m.host)).toBe("prv_1/model-a");
});

test("a failed PUT reconciles back to server truth", async () => {
  const serverPins = ["prv_1/existing"];
  mockFetch((call) => {
    if (call.url === "/api/settings/pinned-models" && call.method === "GET") {
      return jsonResponse({ ok: true, pinned: serverPins });
    }
    if (call.url === "/api/settings/pinned-models" && call.method === "PUT") {
      return new Response(JSON.stringify({ ok: false, error: "rejected" }), { status: 400 });
    }
    throw new Error(`unexpected fetch: ${call.method} ${call.url}`);
  });

  const m = mount(<Probe />);
  onCleanup(m.unmount);
  await settleUntil(() => shown(m.host) === "prv_1/existing", "initial hydration");

  act(() => { m.host.querySelector<HTMLButtonElement>('[data-pin="b"]')!.click(); });
  await settleUntil(() => shown(m.host) === "prv_1/existing", "reconciled back to server truth");
});
