import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import type { AcpProviderQuotaEntry } from "@shared/api-contracts";
import { ContextBudgetPill } from "@/routes/window/chat/ContextBudgetPill";
import { useAcpQuotaStore } from "@/store/acp-quotas";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mount, settleUntil } from "../helpers/mount.js";

const usage = (inputTokens: number) => ({ inputTokens, budgetTokens: 100_000, updatedAt: "2026-10-08T00:00:00Z" });
const NOW_ISO = "2026-12-14T10:00:00.000Z";

const CODEX_WORK: AcpProviderQuotaEntry = {
  providerName: "codex-work",
  status: "ok",
  groupName: "Codex",
  buckets: [
    { id: "c1-5h", name: "5-hour limit", window: "5h", remainingFraction: 0.74, remainingPercent: 74, resetAt: "2026-12-14T12:14:00.000Z" },
    { id: "c1-7d", name: "Weekly limit", window: "weekly", remainingFraction: 0.8, remainingPercent: 80, resetAt: "2026-12-18T10:00:00.000Z" }
  ],
  fetchedAt: NOW_ISO,
  cached: false
};

const CODEX_LOW: AcpProviderQuotaEntry = {
  providerName: "codex-side",
  status: "ok",
  groupName: "Codex",
  buckets: [
    { id: "c2-5h", name: "5-hour limit", window: "5h", remainingFraction: 0.12, remainingPercent: 12, resetAt: "2026-12-14T11:00:00.000Z" }
  ],
  fetchedAt: NOW_ISO,
  cached: false
};

const CODEX_ERR: AcpProviderQuotaEntry = {
  providerName: "codex-backup",
  status: "error",
  error: "CLI token expired while contacting auth server",
  fetchedAt: NOW_ISO
};

beforeEach(() => {
  useAcpQuotaStore.getState().reset();
});

afterEach(() => {
  runCleanups();
  useAcpQuotaStore.getState().reset();
});

test("clicking the ring opens a desktop popover with Context window details, grouped Subscription Quotas, expandable accounts, and All quotas link", async () => {
  const requested: string[] = [];
  mockFetch((call) => {
    requested.push(call.url);
    return jsonResponse({ ok: true, providers: [CODEX_WORK, CODEX_LOW, CODEX_ERR] });
  });

  useAcpQuotaStore.setState({
    loaded: true,
    loading: false,
    fetchedAtMs: Date.now(),
    providerNames: ["codex-work", "codex-side", "codex-backup"],
    byProvider: { "codex-work": CODEX_WORK, "codex-side": CODEX_LOW, "codex-backup": CODEX_ERR },
    lastKnownGroup: {
      "codex-work": { groupName: "Codex", isCindy: false },
      "codex-side": { groupName: "Codex", isCindy: false },
      "codex-backup": { groupName: "Codex", isCindy: false }
    }
  });

  const m = mount(
    <MemoryRouter>
      <ContextBudgetPill usage={usage(32_000)} />
    </MemoryRouter>
  );

  const trigger = m.host.querySelector<HTMLButtonElement>('[data-slot="context-ring-trigger"]')!;
  act(() => {
    trigger.click();
  });

  await settleUntil(() => document.querySelector('[data-slot="context-quotas-popover"]') !== null, "popover opens");
  const popover = document.querySelector<HTMLElement>('[data-slot="context-quotas-popover"]')!;
  expect(popover.textContent).toContain("Context window");
  expect(popover.textContent).toContain("32k / 100k tokens");
  expect(popover.textContent).toContain("32%");
  expect(popover.textContent).toContain("Subscription quotas (3)");
  expect(popover.textContent).toContain("Codex");
  expect(popover.textContent).toContain("2 alert");
  expect(popover.querySelector('[data-slot="context-popover-all-quotas"]')?.textContent).toContain("All quotas");

  // Expand Codex pool to inspect individual accounts and trigger per-account refresh.
  const poolToggle = popover.querySelector<HTMLButtonElement>('[data-slot="popover-quota-pool"] button')!;
  act(() => {
    poolToggle.click();
  });
  const rows = [...popover.querySelectorAll('[data-slot="popover-quota-account-row"]')];
  expect(rows).toHaveLength(3);
  expect(rows[2]!.textContent).toContain("CLI token expired while contacting auth server");

  const refreshSide = popover.querySelector<HTMLButtonElement>('button[aria-label="Refresh codex-side quota"]')!;
  act(() => {
    refreshSide.click();
  });
  await settleUntil(
    () => requested.some((u) => u.includes("provider=codex-side") && u.includes("refresh=1")),
    "per-account refresh fires from popover"
  );
});

test("popover sums multi-account personal credit pools independently of provider order", async () => {
  const makePersonal = (providerName: string, available: string): AcpProviderQuotaEntry => ({
    providerName,
    status: "ok",
    groupName: "Cindy",
    buckets: [],
    balance: {
      kind: "personal",
      available,
      planCredits: available,
      purchasedCredits: "0",
      promotionalCredits: "0",
      observedAt: NOW_ISO
    },
    fetchedAt: NOW_ISO,
    cached: false
  });

  const a = makePersonal("cindy-a", "10");
  const b = makePersonal("cindy-b", "90");

  useAcpQuotaStore.setState({
    loaded: true,
    loading: false,
    fetchedAtMs: Date.now(),
    providerNames: ["cindy-a", "cindy-b"],
    byProvider: { "cindy-a": a, "cindy-b": b },
    lastKnownGroup: {
      "cindy-a": { groupName: "Cindy", isCindy: true },
      "cindy-b": { groupName: "Cindy", isCindy: true }
    }
  });

  const m = mount(
    <MemoryRouter>
      <ContextBudgetPill usage={usage(20_000)} />
    </MemoryRouter>
  );
  act(() => {
    m.host.querySelector<HTMLButtonElement>('[data-slot="context-ring-trigger"]')!.click();
  });
  await settleUntil(() => document.querySelector('[data-slot="context-quotas-popover"]') !== null, "popover opens");
  expect(document.querySelector('[data-pool-id="cindy"]')?.textContent).toContain("100 cr");

  // Reversing provider order keeps the exact same aggregate summary.
  act(() => {
    useAcpQuotaStore.setState({ providerNames: ["cindy-b", "cindy-a"] });
  });
  expect(document.querySelector('[data-pool-id="cindy"]')?.textContent).toContain("100 cr");
});

test("opening the popover requests cachedOnly=1 snapshots and renders unfetched accounts cleanly without errors", async () => {
  const requested: string[] = [];
  mockFetch((call) => {
    requested.push(call.url);
    return jsonResponse({
      ok: true,
      providers: [
        {
          providerId: "codex-fresh",
          providerName: "codex-fresh",
          status: "unfetched",
          groupName: "Codex",
          isCindy: false
        }
      ]
    });
  });

  const m = mount(
    <MemoryRouter>
      <ContextBudgetPill usage={usage(25_000)} />
    </MemoryRouter>
  );

  act(() => {
    m.host.querySelector<HTMLButtonElement>('[data-slot="context-ring-trigger"]')!.click();
  });
  await settleUntil(() => document.querySelector('[data-slot="popover-quota-pool"]') !== null, "unfetched pool renders");
  expect(requested.some((u) => u.includes("/api/settings/acp/quotas?cachedOnly=1"))).toBe(true);
  expect(requested.some((u) => u.includes("refresh=1"))).toBe(false);

  const pool = document.querySelector<HTMLElement>('[data-slot="popover-quota-pool"]')!;
  expect(pool.textContent).toContain("Codex");
  expect(pool.textContent).toContain("Not checked");
  expect(pool.textContent).not.toContain("Error");

  act(() => {
    pool.querySelector<HTMLButtonElement>("button")!.click();
  });
  await settleUntil(() => document.querySelector('[data-slot="popover-quota-account-row"]') !== null, "account row expands");
  const row = document.querySelector<HTMLElement>('[data-slot="popover-quota-account-row"]')!;
  expect(row.textContent).toContain("Not checked yet");
});
