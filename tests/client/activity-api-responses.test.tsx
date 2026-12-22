import { beforeEach, expect, spyOn, test } from "bun:test";
import { act, type ReactNode } from "react";
import { CallDetailPanel } from "@/routes/activity/CallDetailPanel";
import { useActivityData } from "@/routes/activity/useActivityData";
import type { ActivityCall } from "@/routes/activity/types";
import type { ActivityQueryFilters } from "@/routes/activity/useActivityFilters";
import { mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle, type Mounted } from "../helpers/mount.js";

let view: Mounted | null = null;
let filterId = 0;

beforeEach(() => {
  view = null;
});

/** Renders into the test's one root: the first call mounts it, a later one
 *  renders the new tree into it. */
async function render(node: ReactNode) {
  if (view) view.rerender(node);
  else view = await mountAsync(node);
  await settle();
}

async function mountList() {
  const queryFilters: ActivityQueryFilters = {
    status: null, view: null, agent: null, purpose: null, provider: null, model: null,
    scopeType: null, day: null, fallback: null, q: `response-test-${++filterId}`
  };
  let state!: ReturnType<typeof useActivityData>;
  function Probe() {
    state = useActivityData({ filterKey: JSON.stringify(queryFilters), queryFilters });
    return null;
  }
  await render(<Probe />);
  return () => state;
}

function call(id: string): ActivityCall {
  return {
    id, purpose: "fixture", scopeType: null, scopeId: null,
    providerName: "openai", provider: "openai", model: "fixture-model", baseURL: null, apiMode: null,
    metadata: null, inputTokens: null, outputTokens: null,
    reasoningTokens: null, cacheReadTokens: null, cacheWriteTokens: null,
    status: "succeeded", error: null, startedAt: null, finishedAt: null,
    latencyMs: null, ttftMs: null,
    createdAt: "2026-08-01T12:00:00.000Z", updatedAt: "2026-08-01T12:00:00.000Z",
    cost: null
  };
}

const failures = [
  { name: "HTTP error message", response: () => Response.json({ error: "Activity unavailable" }, { status: 503 }), message: "Activity unavailable" },
  { name: "business error", response: () => Response.json({ ok: false, error: "Activity rejected" }), message: "Activity rejected" }
];

for (const scenario of failures) {
  test(`Activity initial load reports ${scenario.name}`, async () => {
    mockFetch(() => scenario.response());
    const state = await mountList();
    expect(state().error).toBe(scenario.message);
    expect(state().currentData).toBeNull();
    expect(state().initialLoading).toBe(false);
    expect(state().refreshing).toBe(false);
  });

  test(`Activity pagination reports ${scenario.name} and preserves loaded rows`, async () => {
    const calls = Array.from({ length: 20 }, (_, index) => call(`call-${index}`));
    const requests: URL[] = [];
    mockFetch((request) => {
      const url = new URL(request.url, "http://localhost");
      requests.push(url);
      return url.searchParams.has("before") ? scenario.response() : Response.json({ calls });
    });
    const state = await mountList();
    await act(async () => { state().loadMore(); });
    await settle();
    // The older page's failure, not the list's: the list is still good.
    expect(state().paginationError).toBe(scenario.message);
    expect(state().error).toBe("");
    expect(state().calls).toEqual(calls);
    expect(state().loadingMore).toBe(false);
    expect(state().hasMore).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.searchParams.get("before")).toBe(calls[19]!.createdAt);
    expect(requests[1]!.searchParams.get("beforeId")).toBe(calls[19]!.id);
    expect(requests[1]!.searchParams.get("q")).toBe(requests[0]!.searchParams.get("q"));
  });

  test(`Activity detail displays ${scenario.name}`, async () => {
    mockFetch(() => scenario.response());
    await render(<CallDetailPanel callId="call-detail" onClose={() => {}} />);
    const panel = document.querySelector("[data-call-detail]");
    expect(panel?.textContent).toContain(scenario.message);
    expect(panel?.textContent).not.toContain("Loading");
    expect(panel?.querySelector("[data-call-fields]") === null).toBe(true);
  });
}

function pendingBody(signal: AbortSignal) {
  return new Response(new ReadableStream({
    start(controller) {
      signal.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")), { once: true });
    }
  }));
}

for (const count of [0, 1, 20]) {
  test(`Activity clears pagination errors after a retry returns ${count} rows`, async () => {
    const calls = Array.from({ length: 20 }, (_, index) => call(`call-${index}`));
    const older = Array.from({ length: count }, (_, index) => call(`older-${index}`));
    let fail = true;
    const cursors: string[] = [];
    mockFetch((request) => {
      const url = new URL(request.url, "http://localhost");
      if (!url.searchParams.has("before")) return Response.json({ calls });
      cursors.push(url.search);
      return fail
        ? new Response("Unavailable", { status: 502 })
        : Response.json({ calls: older });
    });
    const state = await mountList();
    await act(async () => { state().loadMore(); });
    expect(state().paginationError).toBe("HTTP 502");
    expect(state().calls).toEqual(calls);
    fail = false;
    await act(async () => { state().loadMore(); });
    expect(cursors).toHaveLength(2);
    expect(cursors[1]).toBe(cursors[0]);
    expect(state().paginationError).toBe("");
    expect(state().error).toBe("");
    expect(state().calls).toEqual([...calls, ...older]);
    expect(state().hasMore).toBe(count === 20);
    expect(state().loadingMore).toBe(false);
  });
}

test("Activity detail ignores an aborted body and renders the newly selected call", async () => {
  let oldSignal!: AbortSignal;
  mockFetch(({ init }) => {
    oldSignal = init!.signal!;
    return pendingBody(oldSignal);
  });
  await render(<CallDetailPanel callId="old" onClose={() => {}} />);
  mockFetch(() => Response.json({ call: {
    ...call("newest"), status: "failed", error: { message: "Provider rejected the request" }
  } }));
  await render(<CallDetailPanel callId="newest" onClose={() => {}} />);
  expect(oldSignal.aborted).toBe(true);
  const panel = document.querySelector("[data-call-detail]");
  expect(panel?.textContent).toContain("newest");
  expect(panel?.querySelector("[data-call-error]")?.textContent).toContain("Provider rejected the request");
  expect(panel?.querySelector("[data-call-fields]")).not.toBeNull();
  expect(panel?.textContent).not.toContain("Aborted");
});

test("Activity detail: a wrapped provider failure leads with the provider's own reason", async () => {
  // How the SDK's schema check wraps the provider's error object.
  const wrapped = 'Type validation failed: Value: {"error":{"message":"litellm.APIError: '
    + 'Our servers are currently overloaded. Please try again later.","type":null,'
    + '"param":null,"code":"500"}}.\nError message: [\n  {\n    "code": "invalid_union"';
  mockFetch(() => Response.json({ call: { ...call("call-wrapped"), status: "failed", error: { message: wrapped } } }));
  await render(<CallDetailPanel callId="call-wrapped" onClose={() => {}} />);
  const reason = document.querySelector("[data-call-detail] [data-call-error]")?.textContent ?? "";
  expect(reason).toContain("Our servers are currently overloaded");
  expect(reason).not.toContain("Type validation failed");
});

test("Activity detail: a call that fails to load says why and can retry", async () => {
  let reads = 0;
  mockFetch(() => {
    reads++;
    return reads === 1 ? Response.json({ error: "Activity unavailable" }, { status: 503 }) : Response.json({ call: call("call-detail") });
  });
  await render(<CallDetailPanel callId="call-detail" onClose={() => {}} />);
  const panel = document.querySelector("[data-call-detail]")!;
  const state = panel.querySelector('[data-slot="state-message"]')!;
  expect(state.querySelector("h2")!.textContent).toBe("Couldn't load this call");
  expect(state.textContent).toContain("Activity unavailable");
  await act(async () => { [...state.querySelectorAll("button")].find((b) => b.textContent === "Retry")!.click(); });
  await settle();
  expect(panel.querySelector('[data-slot="state-message"]') === null).toBe(true);
  expect(panel.querySelector("[data-call-fields]")).not.toBeNull();
});


test("Activity detail: a panel kept open across midnight names yesterday's reply by its date", async () => {
  const zone = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  process.env.TZ = "UTC";
  const clock = spyOn(Date, "now").mockReturnValue(Date.parse("2026-08-03T23:55:00.000Z"));
  try {
    mockFetch(() => Response.json({ call: {
      ...call("call-late"), purpose: "manager_stop_check",
      metadata: { judgement: { options: ["decision", "result", "nothing"], answer: "nothing", subject: { replySeq: 9, replyAt: "2026-08-03T23:50:00.000Z" } } }
    } }));
    // Mounted with nothing open; a call is opened the next morning.
    await render(<CallDetailPanel callId={null} onClose={() => {}} />);
    clock.mockReturnValue(Date.parse("2026-08-04T08:00:00.000Z"));
    await render(<CallDetailPanel callId="call-late" onClose={() => {}} />);
    expect(document.querySelector("[data-call-detail] [data-judgement-about]")?.textContent).toBe("About the reply at Aug 3 23:50");
  } finally {
    clock.mockRestore();
    process.env.TZ = zone;
  }
});

test("Activity detail: copies call ID from header and toggles JSON wrapping without folding", async () => {
  const writes: string[] = [];
  const origClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const origSecure = Object.getOwnPropertyDescriptor(window, "isSecureContext");
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => { writes.push(text); } }
  });
  try {
    mockFetch(() => Response.json({ call: {
      ...call("llm_copy_123"),
      metadata: { acpSessionId: "8f0c6e2f-9b6e-496d-922c-06267b4bcb12" }
    } }));
    await render(<CallDetailPanel callId="llm_copy_123" onClose={() => {}} />);
    const panel = document.querySelector("[data-call-detail]")!;

    const copyBtn = panel.querySelector<HTMLButtonElement>('button[aria-label="Copy call ID"]')!;
    expect(copyBtn === null).toBe(false);
    await act(async () => { copyBtn.click(); });
    expect(writes).toEqual(["llm_copy_123"]);

    const details = panel.querySelector("section details") as HTMLDetailsElement;
    // Secondary raw metadata starts collapsed; toggling wrap keeps its open state untouched.
    expect(details.open).toBe(false);
    const wrapBtn = panel.querySelector<HTMLButtonElement>('section summary button[aria-pressed]')!;
    expect(wrapBtn === null).toBe(false);
    const beforePressed = wrapBtn.getAttribute("aria-pressed");
    await act(async () => { wrapBtn.click(); });
    expect(details.open).toBe(false);
    expect(wrapBtn.getAttribute("aria-pressed")).not.toBe(beforePressed);
    const pre = details.querySelector("pre")!;
    if (wrapBtn.getAttribute("aria-pressed") === "true") {
      expect(pre.className).toContain("whitespace-pre-wrap");
    } else {
      expect(pre.className).not.toContain("whitespace-pre-wrap");
    }
  } finally {
    if (origClipboard) Object.defineProperty(navigator, "clipboard", origClipboard);
    else delete (navigator as { clipboard?: unknown }).clipboard;
    if (origSecure) Object.defineProperty(window, "isSecureContext", origSecure);
    else delete (window as { isSecureContext?: unknown }).isSecureContext;
  }
});

test("Activity detail KPI strip and cost split format percentages on 0-100 scale and preserve billed failed calls", async () => {
  mockFetch(() => Response.json({
    call: {
      ...call("llm_billed_fail"),
      status: "failed",
      inputTokens: 1_000,
      outputTokens: 100,
      cacheReadTokens: null,
      cost: {
        source: "reported",
        micros: 10_000,
        apiMicros: 10_000,
        priceProvider: "Anthropic",
        priceOrigin: "reported",
        dataDate: null,
        reportedBy: "Anthropic",
        note: null
      },
      tokenSplit: {
        rows: [
          { kind: "cache_read", tokens: 800, micros: 2_000 },
          { kind: "uncached_input", tokens: 200, micros: 5_000 },
          { kind: "output", tokens: 100, micros: 3_000 }
        ]
      }
    }
  }));
  await render(<CallDetailPanel callId="llm_billed_fail" onClose={() => {}} />);
  const panel = document.querySelector("[data-call-detail]")!;
  const kpi = panel.querySelector('[data-slot="call-detail-kpi"]')?.textContent ?? "";
  expect(kpi).toContain("Provider reported");
  expect(kpi).not.toContain("No charge");
  expect(kpi).toContain("Cache unreported");
  expect(kpi).not.toContain("No tokens");

  const splitText = panel.querySelector("[data-call-cost]")?.textContent ?? "";
  expect(splitText).toContain("80.0% of in");
  expect(splitText).toContain("20.0% of in");
});
