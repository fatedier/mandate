import { afterEach, describe, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import {
  useSaveUnit,
  useSettingsConfig,
  type SaveUnitState
} from "@/routes/settings/settings-config";
import { SettingsConfigProvider } from "@/routes/settings/SettingsConfigProvider";
import type { SettingsConfigResponse, SettingsConfigUpdate } from "@shared/settings";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, withFetch } from "../helpers/fetch.js";
import { mount, settleRounds } from "../helpers/mount.js";

function render(node: ReactNode): void {
  mount(node);
}

async function actAsync<T>(run: () => Promise<T>): Promise<T> {
  let result: T | undefined;
  await act(async () => {
    result = await run();
  });
  return result as T;
}

/** Only the fields the probes below read; cast keeps the fixtures small. */
function mockConfig(preferences: string, restartRequired = false): SettingsConfigResponse {
  return {
    ok: true,
    restartRequired,
    agent: { preferences }
  } as SettingsConfigResponse;
}

type Store = ReturnType<typeof useSettingsConfig>;
let storeState: Store | null = null;

function StoreProbe(): null {
  storeState = useSettingsConfig();
  return null;
}

type PreferencesForm = { preferences: string };
let unitState: SaveUnitState<PreferencesForm> | null = null;

function PreferencesUnitProbe(props: {
  buildPatch?: (form: PreferencesForm, config: SettingsConfigResponse) => SettingsConfigUpdate;
  restartReason?: string;
}): null {
  unitState = useSaveUnit<PreferencesForm>({
    derive: (config) => ({ preferences: config.agent.preferences }),
    buildPatch: props.buildPatch ?? ((form) => ({ agent: { preferences: form.preferences } })),
    restartReason: props.restartReason
  });
  return null;
}

afterEach(() => {
  // Unmount before the probes' captured state is cleared.
  runCleanups();
  storeState = null;
  unitState = null;
});

describe("SettingsConfigProvider / useSettingsConfig", () => {
  test("restart reasons collect only for restart-required saves with a reason, deduplicated", async () => {
    const responses = [
      mockConfig("auto"),
      mockConfig("a", true), // reason passed + restart → appended
      mockConfig("b", true), // same reason again → deduplicated
      mockConfig("c", true), // second distinct reason → appended
      mockConfig("d", false), // reason passed but no restart → skipped
      mockConfig("e", true) // restart but no reason passed → skipped
    ];
    await withFetch(
      (_call, index) => jsonResponse(responses[index]!),
      async () => {
        render(
          <SettingsConfigProvider>
            <StoreProbe />
          </SettingsConfigProvider>
        );
        await settleRounds();
        await actAsync(() => storeState!.savePatch({}, "Server settings"));
        await actAsync(() => storeState!.savePatch({}, "Server settings"));
        await actAsync(() => storeState!.savePatch({}, "Voice settings"));
        await actAsync(() => storeState!.savePatch({}, "Memory settings"));
        await actAsync(() => storeState!.savePatch({}));
        await settleRounds();
        expect(storeState!.restartReasons).toStrictEqual(["Server settings", "Voice settings"]);

        act(() => {
          storeState!.clearRestartReasons();
        });
        await settleRounds();
        expect(storeState!.restartReasons).toEqual([]);
      }
    );
  });

});

describe("a save outlives the visit that made it", () => {
  /** A server whose saves answer only when let go; a read answers with what it holds then. */
  function server(start: string) {
    let held = mockConfig(start);
    const saves: Array<() => void> = [];
    const handler = (call: { method?: string; init?: RequestInit }) => {
      if (call.method === "POST") {
        const body = JSON.parse(String(call.init!.body)) as { agent: { preferences: string } };
        return new Promise<Response>((resolve) => {
          saves.push(() => {
            held = mockConfig(body.agent.preferences, Boolean((body as { restart?: boolean }).restart));
            resolve(jsonResponse(held));
          });
        });
      }
      return jsonResponse(held);
    };
    return { handler, letGo: () => saves.shift()!() };
  }

  test("a save that needs a restart and lands while Settings is closed shows its reason on the next visit", async () => {
    const s = server("auto");
    await withFetch(s.handler, async () => {
      const first = mount(<SettingsConfigProvider><StoreProbe /></SettingsConfigProvider>);
      await settleRounds();
      act(() => { void storeState!.savePatch({ agent: { preferences: "English" }, restart: true } as unknown as SettingsConfigUpdate, "Agent preferences").catch(() => {}); });
      await settleRounds();
      first.unmount();
      await act(async () => { s.letGo(); });
      await settleRounds();
      mount(<SettingsConfigProvider><StoreProbe /></SettingsConfigProvider>);
      await settleRounds();
      expect(storeState!.restartReasons).toEqual(["Agent preferences"]);
    });
  });
});

describe("useSaveUnit", () => {
  test("save failure surfaces the server error and keeps the edit dirty", async () => {
    await withFetch(
      (_call, index) =>
        index === 0
          ? jsonResponse(mockConfig("auto"))
          : jsonResponse({ ok: false, error: "save exploded" }, 500),
      async () => {
        render(
          <SettingsConfigProvider>
            <PreferencesUnitProbe />
            <StoreProbe />
          </SettingsConfigProvider>
        );
        await settleRounds();
        act(() => {
          unitState!.setForm((prev) => ({ ...prev, preferences: "English" }));
        });
        act(() => {
          unitState!.footer.onSave();
        });
        await settleRounds();
        // A save that was sent and failed says so; the server's text goes below.
        expect(unitState!.footer.error).toEqual({ message: "Couldn't save.", detail: "save exploded" });
        expect(unitState!.footer.dirty).toBe(true);
        expect(unitState!.footer.saving).toBe(false);
        expect(unitState!.footer.justSaved).toBe(false);
        expect(unitState!.form).toEqual({ preferences: "English" }); // edit preserved
        expect(storeState!.config?.agent.preferences).toBe("auto"); // config untouched
      }
    );
  });

});

// A unit saved as it changes (Routing's chains): each edit is saved at once;
// edits made while one is on its way are saved after it, as they stand then,
// and no answer puts back an edit made after it was sent.
describe("useSaveUnit.saveNow", () => {
  const edit = (preferences: string) => act(() => { unitState!.saveNow((prev) => ({ ...prev, preferences })); });

  test("a change whose save fails right after the save before it landed stays, and onSave sends it", async () => {
    const bodies: string[] = [];
    let releaseFirst: () => void = () => {};
    await withFetch(
      (call, index) => {
        if (index === 0) return jsonResponse(mockConfig("auto"));
        const body = JSON.parse(String(call.init?.body)) as { agent: { preferences: string } };
        bodies.push(body.agent.preferences);
        if (bodies.length === 1) return new Promise<Response>((resolve) => { releaseFirst = () => resolve(jsonResponse(mockConfig("Low"))); });
        if (bodies.length === 2) return jsonResponse({ ok: false, error: "settings file is read-only" }, 500);
        return jsonResponse(mockConfig(body.agent.preferences));
      },
      async () => {
        render(<SettingsConfigProvider><PreferencesUnitProbe /></SettingsConfigProvider>);
        await settleRounds();
        edit("Low");
        await settleRounds();
        // Back to what is saved, while Low is on its way.
        edit("auto");
        await act(async () => { releaseFirst(); });
        await settleRounds();
        expect(bodies).toStrictEqual(["Low", "auto"]);
        expect(unitState!.form).toEqual({ preferences: "auto" });
        expect(unitState!.footer.error?.message).toBe("Couldn't save.");
        act(() => { unitState!.footer.onSave(); });
        await settleRounds();
        expect(bodies).toStrictEqual(["Low", "auto", "auto"]);
        expect(unitState!.form).toEqual({ preferences: "auto" });
      }
    );
  });

});
