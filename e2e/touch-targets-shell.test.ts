import { afterAll, beforeAll, expect, test } from "bun:test";
import { type Browser, type Page } from "playwright";
import { fakeVoiceSocket, startServer, type RunningServer } from "./helpers/server.js";
import { startTouchHarness, stopTouchHarness, onPhone, expectFit, phoneFit, runTouchVariants, PNG, PHONE } from "./helpers/touch-targets";
import { pressBack, recordCloseWatchers } from "./helpers/close-requests";
import { settle } from "./helpers/settle.js";
import { waitFor } from "./helpers/wait.js";

// Touch targets: Home and the drawer, a thread, Projects, first
// run, and a mouse's desktop. The rule and the measurement are in
// helpers/touch-targets.ts.
let browser: Browser;
let server: RunningServer;
let threadId = "";
let archivedThreadId = "";
beforeAll(async () => {
  const harness = await startTouchHarness({ server: true });
  browser = harness.browser;
  server = harness.server!;
  threadId = harness.threadId;
  archivedThreadId = harness.archivedThreadId;
}, 60_000);
afterAll(stopTouchHarness);

test("Personal agent and the drawer", async () => {
  const fetchedAt = new Date(Date.now() - 60_000).toISOString();
  const reset5h = new Date(Date.now() + 2 * 3_600_000).toISOString();
  const routeQuotasAndContext = async (page: Page) => {
    await page.route("**/api/agents/threads/*/model", async (route) => {
      const response = await route.fetch();
      const body = await response.json() as { model?: { choices?: Array<Record<string, unknown>> } };
      if (body.model?.choices?.[0]) body.model.choices[0].acpQuota = true;
      await route.fulfill({ response, json: body });
    });
    await page.route("**/api/settings/acp/quotas*", (route) => route.fulfill({
      json: {
        ok: true,
        providers: [
          {
            providerName: "codex-work",
            status: "ok",
            groupName: "Codex",
            buckets: [{ id: "c1-5h", name: "5-hour limit", window: "5h", remainingFraction: 0.74, remainingPercent: 74, resetAt: reset5h }],
            fetchedAt,
            cached: true
          },
          {
            providerName: "codex-side",
            status: "ok",
            groupName: "Codex",
            buckets: [{ id: "c2-5h", name: "5-hour limit", window: "5h", remainingFraction: 0.12, remainingPercent: 12, resetAt: reset5h }],
            fetchedAt,
            cached: true
          }
        ]
      }
    }));
  };
  await runTouchVariants([
    phoneFit("agent", `${server.baseUrl}/agent`, '[aria-label="Open navigation"]'),
    phoneFit("agent with context ring", `${server.baseUrl}/agent`, '[data-slot="context-ring-trigger"]', undefined, routeQuotasAndContext),
    phoneFit("agent, context & quotas sheet", `${server.baseUrl}/agent`, '[data-slot="context-ring-trigger"]', async (page) => {
      await page.locator('[data-slot="context-ring-trigger"]').tap();
      await waitFor(page.locator('[data-slot="context-quotas-sheet"]'));
      await page.locator('[data-slot="popover-quota-pool"] button').first().tap();
      await waitFor(page.locator('[data-slot="popover-quota-accounts"]'));
    }, routeQuotasAndContext),
    phoneFit("drawer", `${server.baseUrl}/agent`, '[aria-label="Open navigation"]', async (page) => {
      await page.getByRole("button", { name: "Open navigation" }).tap();
      await waitFor(page.getByRole("dialog").locator("[data-thread-title]").first());
    }),
  ]);
}, 60_000);

test("the Threads page on each tab, and an archived thread with its menu", async () => {
  const url = `${server.baseUrl}/threads/${archivedThreadId}`;
  await runTouchVariants([
    phoneFit("threads page, active", `${server.baseUrl}/threads`, '[data-slot="thread-row"]'),
    phoneFit("threads page, selecting", `${server.baseUrl}/threads`, '[data-slot="thread-row"]', async (page) => {
      await page.getByRole("button", { name: "Select", exact: true }).tap();
      await page.locator('[data-slot="thread-row"]').first().tap();
      await waitFor(page.locator('[data-slot="threads-selected-count"]', { hasText: "1 selected" }));
    }),
    phoneFit("threads page, archived", `${server.baseUrl}/threads`, '[data-slot="threads-page"]', async (page) => {
      await page.getByRole("tab", { name: /^Archived/ }).tap();
      await waitFor(page.locator('[data-slot="thread-row"]').first());
      await waitFor(page.getByRole("button", { name: "Archived thread actions" }));
    }),
    phoneFit("archived thread", url, '[data-slot="archived-note"]'),
    phoneFit("archived thread, its menu open", url, '[data-slot="archived-note"]', async (page) => {
      await page.getByRole("button", { name: "Thread actions" }).tap();
      await waitFor(page.getByRole("menuitem").first());
    }),
  ]);
}, 60_000);

// Threads open beside the personal agent: on a phone tabs of its panel. More than
// fit: the row ends in its list of all tabs and the "+"; a tab shows the
// thread's conversation.
test("The personal agent's panel with more threads open beside it than fit", async () => {
  const tabs = `${server.baseUrl}/api/agents/personal/thread-tabs`;
  const listed = await (await fetch(`${server.baseUrl}/api/agents/manager/threads`)).json() as { threads: Array<{ id: string }> };
  const open = [threadId, ...listed.threads.map((t) => t.id).filter((id) => id !== threadId)].slice(0, 4);
  for (const id of open) await fetch(tabs, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId: id }) });
  try {
    expectFit("agent's panel, thread tabs past the row", await onPhone(`${server.baseUrl}/agent`, '[role="tablist"][aria-label="View"]', async (page) => {
      await page.getByRole("tablist", { name: "View" }).getByRole("tab", { name: "Panel" }).tap();
      await waitFor(page.getByRole("button", { name: "All tabs" }));
      await page.locator(`[role="tab"][data-thread-tab="${threadId}"]`).tap();
      await waitFor(page.locator('[data-slot="thread-tab-view"] [data-slot="composer"]'));
    }));
  } finally {
    for (const id of open) await fetch(`${tabs}/${id}`, { method: "DELETE" });
  }
}, 60_000);

// The sheet's Close keeps the right end at both of its levels, and the
// phone's Back steps back a level, then closes the sheet, instead of leaving
// the thread.
test("on a phone the tool calls sheet keeps Close at its right end, and Back steps back to the list, then closes it, not the page", async () => {
  const context = await browser.newContext(PHONE);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await recordCloseWatchers(page);
  try {
    const url = `${server.baseUrl}/threads/${threadId}`;
    await page.goto(url);
    await page.locator('[data-slot="tool-run-line"]').first().tap();
    const sheet = page.locator('[data-slot="tool-sheet"]');
    await waitFor(sheet);
    // Risen: measured where it rests.
    await settle(page);
    // Where Close and the left slot sit, against the screen's 390px.
    const ends = async () => {
      const close = await sheet.getByRole("button", { name: "Close", exact: true }).boundingBox();
      // Drawn with the level it belongs to: read, not waited for (a wait for
      // one that is not there took the whole timeout).
      const backButton = sheet.getByRole("button", { name: "All calls in this run", exact: true });
      const back = (await backButton.count()) > 0 ? await backButton.boundingBox() : null;
      return { closeRight: Math.round(close!.x + close!.width), back: back ? Math.round(back.x) : null };
    };
    const list = await ends();
    expect(list.back).toBeNull();
    expect(list.closeRight).toBeGreaterThan(390 - 20);
    await sheet.locator('[data-slot="tool-call"]').nth(1).tap();
    await waitFor(sheet.locator('[data-slot="tool-details"]'));
    const details = await ends();
    expect(details.closeRight).toBe(list.closeRight);
    expect(details.back).toBeLessThan(20);

    // Back steps back as ‹ does: to the list first, then out of the sheet.
    expect(await pressBack(page)).toBe(true);
    await waitFor(sheet.locator('[data-slot="tool-details"]'), { state: "detached" });
    await waitFor(sheet.locator('[data-slot="tool-call"]').nth(1));
    expect(await sheet.count()).toBe(1);
    expect(await pressBack(page)).toBe(true);
    await waitFor(sheet, { state: "detached" });
    expect(page.url()).toBe(url);
    await waitFor(page.locator('[data-slot="tool-run-line"]').first());
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

// A chat image opens in place, over the thread: never a new tab, whose
// data: URL Chrome refuses to load (the tab stayed blank until reloaded).
test("a chat image opens in place: on a phone the screen's width, closed by Back and ×; on a desktop pane fitted, closed by Esc and a click beside it", async () => {
  const url = `${server.baseUrl}/threads/${threadId}`;
  const thumb = '[data-slot="user-bubble"] button[data-slot="image-open"]';
  const viewer = '[role="dialog"]:has(img[alt="build-12.png"])';
  const settled = (page: Page) => page.waitForFunction(() => document.querySelector('[role="dialog"]')?.getAnimations().length === 0);
  expectFit("thread, an image open", await onPhone(url, thumb, async (page) => {
    await page.locator(thumb).first().tap();
    await waitFor(page.locator(viewer));
  }));

  // The fit check also finishes the thread's read receipt before the viewer
  // variants read it. Back, ×, Escape and the outside click are page-local.
  const checkPhone = async () => {
    const phone = await browser.newContext(PHONE);
    try {
      const page = await phone.newPage();
      page.setDefaultTimeout(8000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await recordCloseWatchers(page);
      await page.goto(url);
      await page.locator(thumb).first().tap();
      const picture = page.locator(`${viewer} img`);
      await waitFor(picture);
      await settled(page);
      const box = (await picture.boundingBox())!;
      expect(Math.round(box.width)).toBe(390);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(844);
      // Back closes the picture, not the thread.
      expect(await pressBack(page)).toBe(true);
      await waitFor(page.locator(viewer), { state: "detached" });
      expect(page.url()).toBe(url);
      await page.locator(thumb).first().tap();
      await page.locator(viewer).getByRole("button", { name: "Close", exact: true }).tap();
      await waitFor(page.locator(viewer), { state: "detached" });
      expect(phone.pages().length).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await phone.close();
    }
  };

  // Half of a 1440px screen: two panes side by side.
  const desktopDevice = { viewport: { width: 720, height: 900 } };
  const checkDesktop = async () => {
    const desktop = await browser.newContext(desktopDevice);
    try {
      const page = await desktop.newPage();
      page.setDefaultTimeout(8000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(url);
      const opener = page.locator(thumb).first();
      const small = (await opener.boundingBox())!;
      await opener.click();
      const picture = page.locator(`${viewer} img`);
      await waitFor(picture);
      await settled(page);
      const box = (await picture.boundingBox())!;
      expect(box.width).toBeGreaterThan(small.width * 3);
      expect(box.x).toBeGreaterThan(0);
      expect(box.x + box.width).toBeLessThan(720);
      expect(box.y).toBeGreaterThan(0);
      expect(box.y + box.height).toBeLessThan(900);
      await page.keyboard.press("Escape");
      await waitFor(page.locator(viewer), { state: "detached" });
      // Focus is back on the thumbnail that opened it.
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-slot") === "image-open");
      await opener.click();
      await waitFor(picture);
      await settled(page);
      // A click on the picture keeps it; one beside it closes it.
      await picture.click();
      expect(await page.locator(viewer).count()).toBe(1);
      await page.mouse.click(8, 450);
      await waitFor(page.locator(viewer), { state: "detached" });
      expect(desktop.pages().length).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await desktop.close();
    }
  };

  await runTouchVariants([
    { where: "thread image, Back and Close", device: PHONE, run: checkPhone },
    { where: "thread image, Escape and outside click", device: desktopDevice, run: checkDesktop },
  ]);
}, 60_000);

test("an image in the composer opens in place too: tapped in its middle on a phone, clicked on a desktop; its × only removes it", async () => {
  const url = `${server.baseUrl}/threads/${threadId}`;
  const thumb = 'button[data-slot="image-open"]:has(img[alt="shot.png"])';
  const viewer = '[role="dialog"]:has(img[alt="shot.png"])';
  const attach = async (page: Page) => {
    await page.locator('input[type="file"]').first().setInputFiles({ name: "shot.png", mimeType: "image/png", buffer: PNG });
    await waitFor(page.locator(thumb));
  };

  const phone = await browser.newContext(PHONE);
  try {
    const page = await phone.newPage();
    page.setDefaultTimeout(8000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await recordCloseWatchers(page);
    await page.goto(url);
    await attach(page);
    // A tap in the middle opens it: the remove button's corner leaves it.
    await page.locator(thumb).tap();
    const picture = page.locator(`${viewer} img`);
    await waitFor(picture);
    expect(await picture.getAttribute("src")).toStartWith("data:image/png;base64,");
    expect(await pressBack(page)).toBe(true);
    await waitFor(page.locator(viewer), { state: "detached" });
    expect(page.url()).toBe(url);
    // Still attached; its × takes it out and opens nothing.
    await page.getByRole("button", { name: "Remove image" }).tap();
    await waitFor(page.locator(thumb), { state: "detached" });
    expect(await page.locator(viewer).count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await phone.close();
  }

  const desktop = await browser.newContext({ viewport: { width: 720, height: 900 } });
  try {
    const page = await desktop.newPage();
    page.setDefaultTimeout(8000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(url);
    await attach(page);
    await page.locator(thumb).click();
    await waitFor(page.locator(`${viewer} img`));
    await page.keyboard.press("Escape");
    await waitFor(page.locator(viewer), { state: "detached" });
    await page.getByRole("button", { name: "Remove image" }).click();
    await waitFor(page.locator(thumb), { state: "detached" });
    expect(await page.locator(viewer).count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await desktop.close();
  }
}, 60_000);

test("a thread: its header, composer, transcript and a tool call's details", async () => {
  const url = `${server.baseUrl}/threads/${threadId}`;
  // Opening a conversation can advance its server-side read receipt and
  // change the transcript. Let the first open of each conversation finish.
  expectFit("thread", await onPhone(url, '[data-slot="tool-run-line"]'));
  const openCall = async (page: Page, index: number) => {
    await page.locator('[data-slot="tool-run-line"]').first().tap();
    // The call rows are mounted while the sheet is still moving.
    await settle(page);
    await page.locator('[data-slot="tool-call"]').nth(index).tap();
  };
  await runTouchVariants([
    phoneFit("thread, a call open", url, '[data-slot="tool-run-line"]', async (page) => {
      await openCall(page, 1);
      await waitFor(page.locator('[data-slot="tool-details"]'));
    }),
    phoneFit("thread, its menu open", url, '[data-slot="tool-run-line"]', async (page) => {
      await page.getByRole("button", { name: "Thread actions" }).tap();
      await waitFor(page.getByRole("menuitem").first());
    }),
    // Sent while a turn runs, messages wait in the composer's queue, each
    // line with its remove. The server is told to queue every send.
    phoneFit("thread, two messages queued", url, '[data-slot="tool-run-line"]', async (page) => {
      const composer = page.getByPlaceholder("Message the manager…");
      for (const text of ["Then check the evict path", "And rerun the race test"]) {
        await composer.fill(text);
        await page.getByRole("button", { name: "Send message" }).tap();
      }
      await waitFor(page.getByRole("button", { name: "Remove queued message" }).nth(1));
    }, async (page) => {
      await page.route("**/api/agents/threads/*/messages", (route) => route.request().method() === "POST"
        ? route.fulfill({ json: { threadId, messageId: null, wakeId: null, queued: true } })
        : route.fallback());
    }),
    phoneFit("thread, an image attached", url, '[data-slot="tool-run-line"]', async (page) => {
      await page.locator('input[type="file"]').first().setInputFiles({ name: "shot.png", mimeType: "image/png", buffer: PNG });
      await waitFor(page.getByRole("button", { name: "Remove image" }));
    }),
  ]);
  const agentUrl = `${server.baseUrl}/agent`;
  // Voice is the personal agent's: started on its page, its bar there. The
  // mic is a silent stream and the socket the test's, so voice is live.
  const listens = (page: Page) => fakeVoiceSocket(page, { type: "ready" }, { silentMic: true });
  const stopsAtOnce = (page: Page) => fakeVoiceSocket(page, { type: "closed", reason: "idle-timeout", afterMs: 300_000 }, { silentMic: true });
  // A thread the agent heard back from: its name on the line over the reply
  // is a control, and opens what the thread said in the sheet.
  expectFit("agent, a thread's notice over a reply", await onPhone(agentUrl, '[data-slot="notice-name"]'));
  await runTouchVariants([
    phoneFit("agent, what a thread said", agentUrl, '[data-slot="notice-name"]', async (page) => {
      await page.locator('[data-slot="notice-name"]').tap();
      await waitFor(page.locator('[data-slot="thread-reply"] [data-slot="thread-reply-go"]'));
    }),
    phoneFit("agent, voice on", agentUrl, '[aria-label="Start voice"]', async (page) => {
      await page.getByRole("button", { name: "Start voice" }).tap();
      await waitFor(page.getByRole("button", { name: /mute microphone/i }).first());
      await waitFor(page.getByText("Listening").first());
    }, listens),
    // Another device took voice: Resume here and Stop, side by side.
    phoneFit("agent, voice moved", agentUrl, '[aria-label="Start voice"]', async (page) => {
      await page.getByRole("button", { name: "Start voice" }).tap();
      await waitFor(page.locator('[data-slot="voice-moved"]').getByRole("button", { name: "Stop" }));
    }, (page) => fakeVoiceSocket(page, { type: "superseded" }, { silentMic: true })),
    // Voice on, then elsewhere: a strip under the top bar.
    phoneFit("memory, voice on", agentUrl, '[aria-label="Start voice"]', async (page) => {
      await page.getByRole("button", { name: "Start voice" }).tap();
      await waitFor(page.getByText("Listening").first());
      await page.getByRole("button", { name: "Open navigation" }).tap();
      await page.locator('[data-slot="nav-more-toggle"]').tap();
      await page.getByRole("button", { name: "Memory" }).first().tap();
      await waitFor(page.locator('[data-slot="voice-strip"]'));
    }, listens),
    // Voice stopped by a limit: why, with Dismiss — above the agent's
    // composer, and in the strip's place elsewhere. The test's socket ends
    // voice the moment it opens.
    phoneFit("agent, voice stopped", agentUrl, '[aria-label="Start voice"]', async (page) => {
      await page.getByRole("button", { name: "Start voice" }).tap();
      await waitFor(page.locator('[data-slot="voice-stopped"] [aria-label="Dismiss"]'));
    }, stopsAtOnce),
    phoneFit("memory, voice stopped", agentUrl, '[aria-label="Start voice"]', async (page) => {
      await page.getByRole("button", { name: "Start voice" }).tap();
      await waitFor(page.locator('[data-slot="voice-stopped"]'));
      await page.getByRole("button", { name: "Open navigation" }).tap();
      await page.locator('[data-slot="nav-more-toggle"]').tap();
      await page.getByRole("button", { name: "Memory" }).first().tap();
      await waitFor(page.locator('[data-slot="voice-stopped-notice"] [aria-label="Dismiss"]'));
    }, stopsAtOnce),
    phoneFit("thread, a generic call open", url, '[data-slot="tool-run-line"]', async (page) => {
      await openCall(page, 3);
      await waitFor(page.getByRole("button", { name: "JSON" }));
      await waitFor(page.getByRole("button", { name: "Copy note" }));
    }),
    phoneFit("thread, a call of only writing open", url, '[data-slot="tool-run-line"]', async (page) => {
      await openCall(page, 4);
      await waitFor(page.getByRole("button", { name: /^Copy a very long argument/ }));
    }),
  ]);
}, 60_000);


test("Projects, and a project's page", async () => {
  await runTouchVariants([
    phoneFit("projects", `${server.baseUrl}/projects`, '[data-slot="project-row"]'),
    phoneFit("project", `${server.baseUrl}/projects/md-project-1-touch`, "text=evicthook"),
  ]);
}, 60_000);

test("first run, and a window that has closed", async () => {
  const fresh = await startServer();
  try {
    // First-run Step 1 (Connect a model), and with its Advanced section open.
    await runTouchVariants([
      phoneFit("first-run setup", `${fresh.baseUrl}/agent`, 'button:has-text("Fetch models")'),
      phoneFit("first-run setup, advanced open", `${fresh.baseUrl}/agent`, 'button:has-text("Fetch models")', async (page) => {
        await page.getByRole("button", { name: /^Advanced/ }).tap();
        await page.locator("#setup-provider-alias").scrollIntoViewIfNeeded();
      }),
      phoneFit("a window not found", `${server.baseUrl}/terminals/window/%40999`, "text=Back to Terminals"),
    ]);
  } finally {
    fresh.cleanup();
  }
}, 90_000);


test("with a mouse nothing changes: no touch area, rows at their desktop height", async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  try {
    await page.goto(`${server.baseUrl}/threads/${threadId}`);
    await waitFor(page.locator('[data-slot="tool-run-line"]').first(), { state: "visible", timeout: 30_000 });
    const shape = await page.evaluate(() => ({
      afterOnButtons: [...document.querySelectorAll("button")].filter((b) => getComputedStyle(b, "::after").content !== "none").length,
      buttons: document.querySelectorAll("button").length,
      threadRow: Math.round(document.querySelector<HTMLElement>("[data-thread-title]")!.getBoundingClientRect().height)
    }));
    expect(shape.buttons).toBeGreaterThan(0);
    expect(shape.afterOnButtons).toBe(0);
    expect(shape.threadRow).toBe(30);
    // Row-filling links and buttons fill their rows on a touch screen only.
    await page.goto(`${server.baseUrl}/memory`);
    await waitFor(page.getByText("project-1 releases are tagged").first(), { state: "visible", timeout: 30_000 });
    const scopeLink = await page.locator('button.hit[data-nav-to]').first().evaluate((a) => Math.round(a.getBoundingClientRect().height));
    expect(scopeLink).toBeLessThanOrEqual(20);
    await page.setViewportSize({ width: 640, height: 900 });
    await page.goto(`${server.baseUrl}/settings?tab=providers&provider=openai`);
    const back = page.locator('[data-slot="provider-mobile-bar"] > button').first();
    await waitFor(back, { state: "visible", timeout: 30_000 });
    expect(await back.evaluate((b) => Math.round(b.getBoundingClientRect().height))).toBeLessThanOrEqual(32);
  } finally {
    await context.close();
  }
}, 30_000);
