import { expect, test } from "bun:test";
import { act } from "react";
import { useProviderChecks } from "@/routes/settings/useProviderChecks";
import { jsonResponse, withFetch } from "../helpers/fetch.js";
import { mount } from "../helpers/mount.js";

let hook: ReturnType<typeof useProviderChecks> | null = null;

function Probe() {
  hook = useProviderChecks();
  return null;
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

test("a check the server could not answer reads as failed, with why", async () => {
  await withFetch(
    () => jsonResponse({ ok: false, error: "provider not found: proxy" }, 400),
    async () => {
      mount(<Probe />);
      act(() => hook!.runCheck("proxy", 0));
      await flush();
      const state = hook!.checks.proxy;
      expect(state?.phase).toBe("done");
      expect(state?.phase === "done" && state.check.result === "failed" ? state.check.message : null).toBe("provider not found: proxy");
    }
  );
});

test("a check asked for other settings while one is on its way drops that answer and checks those settings", async () => {
  const releases: Array<() => void> = [];
  await withFetch(
    () => new Promise((resolve) => {
      releases.push(() => resolve(jsonResponse({ ok: true, providerName: "proxy", result: "ready", modelCount: 1, checkedAt: "2026-01-01T00:00:00.000Z" })));
    }),
    async (calls) => {
      mount(<Probe />);
      act(() => hook!.runCheck("proxy", 3_600_000, "address-1"));
      act(() => hook!.runCheck("proxy", 3_600_000, "address-2"));
      releases[0]!();
      await flush();
      expect(calls.length).toBe(2);
      expect(hook!.checks.proxy).toEqual({ phase: "checking", connection: "address-2" });
      releases[1]!();
      await flush();
      expect(hook!.checks.proxy?.connection).toBe("address-2");
      expect(hook!.checks.proxy?.phase).toBe("done");
    }
  );
});
