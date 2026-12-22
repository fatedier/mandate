import { describe, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { api } from "@/lib/api-paths";
import { GeneralPane } from "@/routes/settings/GeneralPane";
import { SettingsConfigProvider } from "@/routes/settings/SettingsConfigProvider";
import type { SettingsConfigResponse } from "@shared/settings";
import { jsonResponse, withFetch } from "../helpers/fetch.js";
import { mount, settleRounds, typeInto } from "../helpers/mount.js";

/**
 * Settings › General (GeneralPane), mounted behind its config provider with
 * fetch answered per test: Personal agent's name, the storage row, and the token
 * fields of Agents.
 */

/** Only the fields GeneralPane's always-rendered AgentsBlock reads. */
function config(personalAgentName = "", compressionThresholdTokens = 200000, chatMaxTableBytes = 2 * 1024 ** 3): SettingsConfigResponse {
  return {
    ok: true,
    restartRequired: false,
    agent: {
      preferences: "", compressionThresholdTokens, personalAgentName,
      idleCompactionEnabled: true, idleCompactionLeadMinutes: 5, idleCompactionMinTokens: 200000,
      toolReviewEnabled: false, toolReviewRules: "",
      decisionModel: { model: "", reasoningEffort: "provider-default" },
      judgementLlmModel: { model: "", reasoningEffort: "provider-default" }, judgementLlmModelFallbacks: []
    },
    retention: { chatMaxTableBytes, chatToolResultHeadChars: 2000 }
  } as unknown as SettingsConfigResponse;
}

describe("Personal agent's name", () => {
  // The name is typed over "Jarvis" and saved; a blank one saves as Mandate.
  const rows: Array<{ name: string; typed: string; saved: string }> = [
    { name: "Settings › General › the personal agent shows the name and saves a new one", typed: "Friday", saved: "Friday" },
    { name: "a name cleared in Settings saves Mandate: after Start the guide never returns", typed: "  ", saved: "Mandate" }
  ];

  test.each(rows)("$name", async ({ typed, saved }) => {
    const posts: unknown[] = [];
    await withFetch(
      (call) => {
        if (call.url === api.settingsConfig && (call.init?.method ?? "GET") === "POST") {
          const body = JSON.parse(String(call.init!.body)) as { agent: { personalAgentName: string } };
          posts.push(body);
          return jsonResponse(config(body.agent.personalAgentName));
        }
        if (call.url === api.settingsConfig) return jsonResponse(config("Jarvis"));
        if (call.url === api.storageStatus) return jsonResponse({ ok: true, databaseBytes: 1 });
        throw new Error(`unexpected fetch: ${call.url}`);
      },
      async () => {
        const { host } = mount(<MemoryRouter><SettingsConfigProvider><GeneralPane /></SettingsConfigProvider></MemoryRouter>);
        await settleRounds();
        const input = host.querySelector<HTMLInputElement>(`input[aria-label="Personal agent's name"]`)!;
        expect(input.value).toBe("Jarvis");
        // One word for it everywhere a person meets it: "Personal agent", as the sidebar says before it has a name.
        const titles = Array.from(host.querySelectorAll('[data-slot="section-title"]')).map((el) => el.textContent);
        expect([titles.includes("Personal agent"), titles.includes("Your agent")]).toEqual([true, false]);
        await typeInto(input, typed);
        const section = input.closest('[data-slot="settings-section"]')!;
        const save = [...section.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
        await act(async () => { save.click(); });
        await settleRounds();
        expect(posts).toStrictEqual([{ agent: { personalAgentName: saved } }]);
      }
    );
  });
});

describe("GeneralPane storage row", () => {
  let container: HTMLElement | null = null;

  function render(node: ReactNode): void {
    container = mount(node).host;
  }

  function buttonsOf(scope: HTMLElement): HTMLButtonElement[] {
    return Array.from(scope.getElementsByTagName("button")) as unknown as HTMLButtonElement[];
  }

  function buttonLabelled(scope: HTMLElement, label: string): HTMLButtonElement | null {
    return buttonsOf(scope).find((el) => el.textContent === label) ?? null;
  }

  /** The InlineError the row shows: its sentence and the small line below. */
  function inlineError(scope: HTMLElement): { message: string; detail: string | null } | null {
    const el = scope.querySelector('[data-slot="inline-error"]');
    if (!el) return null;
    return { message: el.querySelector("span")?.textContent ?? "", detail: el.querySelector("p")?.textContent ?? null };
  }

  function click(button: HTMLElement): void {
    act(() => {
      button.click();
    });
  }

  /** Renders GeneralPane behind its config provider and lets both GETs settle. */
  async function mountGeneralPane(): Promise<HTMLElement> {
    render(
      <MemoryRouter>
        <SettingsConfigProvider>
          <GeneralPane />
        </SettingsConfigProvider>
      </MemoryRouter>
    );
    await settleRounds();
    return container!;
  }

  test("a failed cleanup says so, with the server's text below, and keeps the size it knew", async () => {
    await withFetch(
      (call) => {
        if (call.url === api.settingsConfig) return jsonResponse(config());
        if (call.url === api.storageStatus) return jsonResponse({ ok: true, databaseBytes: 229_000_000 });
        if (call.url === api.storageCleanup) return jsonResponse({ ok: false, error: "database unavailable" }, 503);
        throw new Error(`unexpected fetch: ${call.url}`);
      },
      async () => {
        const host = await mountGeneralPane();
        expect(host.textContent).toContain("Storage");
        expect(inlineError(host)).toBeNull();
        click(buttonLabelled(host, "Clean up now")!);
        await settleRounds();
        expect(inlineError(host)).toEqual({ message: "Couldn't clean up the database.", detail: "database unavailable" });
        expect(host.textContent).toMatch(/218(\.\d)? MB|229 MB/);
      }
    );
  });

});

/**
 * The token fields of Settings › General › Agents: a count reads
 * with thousands separators in the body font, like the "Default: 500,000"
 * beside it, and as plain digits while it is being edited.
 */
describe("token fields", () => {
  async function withPane(run: (host: HTMLElement, posts: Array<{ agent?: Record<string, unknown> }>) => Promise<void>) {
    const posts: Array<{ agent?: Record<string, unknown> }> = [];
    await withFetch(
      (call) => {
        if (call.url === api.settingsConfig && (call.init?.method ?? "GET") === "POST") {
          posts.push(JSON.parse(String(call.init!.body)));
          return jsonResponse(config("", 170000));
        }
        if (call.url === api.settingsConfig) return jsonResponse(config("", 170000));
        if (call.url === api.storageStatus) return jsonResponse({ ok: true, databaseBytes: 1 });
        throw new Error(`unexpected fetch: ${call.url}`);
      },
      async () => {
        const { host } = mount(<MemoryRouter><SettingsConfigProvider><GeneralPane /></SettingsConfigProvider></MemoryRouter>);
        await settleRounds();
        await run(host, posts);
      }
    );
  }

  const field = (host: HTMLElement, id: string) => host.querySelector<HTMLInputElement>(`#${id}`)!;
  const focus = (input: HTMLInputElement) => act(() => { input.focus(); });
  const blur = (input: HTMLInputElement) => act(() => { input.blur(); });

  test("a count the field refuses stays as typed, grouped neither at rest nor on the way out", async () => {
    await withPane(async (host) => {
      const threshold = field(host, "compression-threshold");
      focus(threshold);
      // Below the threshold's 1,000-token minimum.
      await typeInto(threshold, " 000,999 ");
      blur(threshold);
      expect(threshold.value).toBe(" 000,999 ");
      expect(host.querySelector("#threshold-error")!.textContent).toBe("Enter a whole number of at least 1,000 tokens.");
    });
  });
});

// Idle compaction: a switch row, then while it is on one aligned token-count
// row for the smallest context eligible for idle compaction.
describe("idle compaction", () => {
  async function withPane(run: (host: HTMLElement, posts: Array<{ agent?: Record<string, unknown> }>) => Promise<void>) {
    const posts: Array<{ agent?: Record<string, unknown> }> = [];
    const answer = () => ({ ...config(), agent: { ...(config() as unknown as { agent: Record<string, unknown> }).agent, idleCompactionEnabled: true, idleCompactionLeadMinutes: 5, idleCompactionMinTokens: 150000 } });
    await withFetch(
      (call) => {
        if (call.url === api.settingsConfig && (call.init?.method ?? "GET") === "POST") {
          posts.push(JSON.parse(String(call.init!.body)));
          return jsonResponse(answer());
        }
        if (call.url === api.settingsConfig) return jsonResponse(answer());
        if (call.url === api.storageStatus) return jsonResponse({ ok: true, databaseBytes: 1 });
        throw new Error(`unexpected fetch: ${call.url}`);
      },
      async () => {
        const { host } = mount(<MemoryRouter><SettingsConfigProvider><GeneralPane /></SettingsConfigProvider></MemoryRouter>);
        await settleRounds();
        await run(host, posts);
      }
    );
  }

  test("omits lead minutes, formats and resets smallest context, and hides invalid min tokens when switched off", async () => {
    await withPane(async (host, posts) => {
      expect(host.querySelector('input[aria-label="Minutes before the cache expires"]') === null).toBe(true);
      const minInput = host.querySelector<HTMLInputElement>('input[aria-label="Smallest context to compact"]')!;
      expect(minInput).not.toBeNull();
      expect(minInput.value).toBe("150,000");

      const resetBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Reset smallest context to compact to default"]')!;
      expect(resetBtn.disabled).toBe(false);
      await act(async () => { resetBtn.click(); });
      expect(minInput.value).toBe("200,000");
      expect(resetBtn.disabled).toBe(true);

      await typeInto(minInput, "0");
      const toggle = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Compact idle threads"]')!;
      await act(async () => { toggle.click(); });
      const section = toggle.closest('[data-slot="settings-section"]')!;
      const save = [...section.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
      expect(save.disabled).toBe(false);
      await act(async () => { save.click(); });
      await settleRounds();
      expect(posts.at(-1)?.agent).toMatchObject({ idleCompactionEnabled: false });
      expect(Object.hasOwn(posts.at(-1)!.agent!, "idleCompactionMinTokens")).toBe(false);
      expect(Object.hasOwn(posts.at(-1)!.agent!, "idleCompactionLeadMinutes")).toBe(false);
    });
  });
});

// Settings › Storage: shows database size and manual cleanup without a chat
// history limit input or Save footer.
describe("Settings › Storage", () => {
  test("shows database size and Clean up now without Chat history limit or Save footer", async () => {
    let cleanups = 0;
    await withFetch(
      (call) => {
        if (call.url === api.settingsConfig) return jsonResponse(config());
        if (call.url === api.storageStatus) return jsonResponse({ ok: true, databaseBytes: 120 * 1024 * 1024 });
        if (call.url === api.storageCleanup && call.init?.method === "POST") {
          cleanups += 1;
          return jsonResponse({
            ok: true,
            bytesBefore: 120 * 1024 * 1024,
            bytesAfter: 84 * 1024 * 1024,
            toolResultsTruncated: 3
          });
        }
        throw new Error(`unexpected fetch: ${call.url}`);
      },
      async () => {
        const { host } = mount(<MemoryRouter><SettingsConfigProvider><GeneralPane /></SettingsConfigProvider></MemoryRouter>);
        await settleRounds();
        const row = host.querySelector<HTMLElement>("#setting-storage-cleanup")!;
        const section = row.closest<HTMLElement>('[data-slot="settings-section"]')!;
        expect(section.textContent).toContain("120 MB stored.");
        expect(host.querySelector("#chat-history-limit") === null).toBe(true);
        expect([...section.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Clean up now"]);

        const cleanBtn = section.querySelector("button")!;
        await act(async () => { cleanBtn.click(); });
        await settleRounds();
        expect(cleanups).toBe(1);
        expect(section.textContent).toContain("84 MB stored.");
      }
    );
  });
});

describe("GeneralPane background tasks section", () => {
  test("saves schedules.enabled and memory.dream.enabled via Settings API and omits Logging controls", async () => {
    const posts: unknown[] = [];
    let current = {
      ...config(),
      schedules: { enabled: true },
      memory: { embedding: { model: "" }, dream: { enabled: true } }
    };
    await withFetch(
      (call) => {
        if (call.url === api.settingsConfig && call.init?.method === "POST") {
          const sent = JSON.parse(String(call.init.body)) as Record<string, unknown>;
          posts.push(sent);
          current = {
            ...current,
            ...(sent.schedules ? { schedules: { ...current.schedules, ...(sent.schedules as object) } } : {}),
            ...(sent.memory ? { memory: { ...current.memory, ...(sent.memory as object) } } : {})
          };
          return jsonResponse(current);
        }
        if (call.url === api.settingsConfig) return jsonResponse(current);
        if (call.url === api.storageStatus) return jsonResponse({ ok: true, databaseBytes: 1 });
        throw new Error(`unexpected fetch: ${call.url}`);
      },
      async () => {
        const { host } = mount(<MemoryRouter><SettingsConfigProvider><GeneralPane /></SettingsConfigProvider></MemoryRouter>);
        await settleRounds();

        // Toggle Schedules and Dream maintenance switches off and Save.
        const schedSwitch = host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Run scheduled checks"]')!;
        const dreamSwitch = host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Enable dream maintenance"]')!;
        expect([schedSwitch.getAttribute("aria-checked"), dreamSwitch.getAttribute("aria-checked")]).toEqual(["true", "true"]);
        await act(async () => { schedSwitch.click(); });
        await act(async () => { dreamSwitch.click(); });
        const bgSection = schedSwitch.closest('[data-slot="settings-section"]')!;
        expect(bgSection.textContent).toContain("View history");
        const bgSave = [...bgSection.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
        await act(async () => { bgSave.click(); });
        await settleRounds();
        expect(posts).toContainEqual({
          schedules: { enabled: false },
          memory: { dream: { enabled: false } }
        });

        // Logging controls are intentionally omitted from General settings.
        expect(host.querySelector('[data-setting-anchor="logging-level"]') === null).toBe(true);
        expect(host.querySelector('[data-setting-anchor="logging-stream-trace"]') === null).toBe(true);
      }
    );
  });
});
