import { expect, spyOn, test } from "bun:test";
import { errors } from "playwright";
import { browserForFile } from "./helpers/browser.js";
import { waitFor, waitForSelector } from "./helpers/wait.js";

const browser = browserForFile();

test("checks soon after a late element appears", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent("<main></main>");
    await page.evaluate(() => {
      // The long wait's backoff has reached its first 500 ms gap by then.
      setTimeout(() => {
        document.querySelector("main")!.innerHTML = `<button data-shown="${performance.now()}">Ready</button>`;
      }, 460);
    });
    await waitFor(page.getByRole("button"), { timeout: 3000 });
    const lag = await page.evaluate(() => performance.now() - Number(document.querySelector("button")!.dataset.shown));
    expect(lag).toBeLessThan(220);
  } finally {
    await page.close();
  }
});

test("keeps the page's timeout and stops looking after it expires", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent("<main></main>");
    page.setDefaultTimeout(150);
    const locator = page.getByText("Missing");
    const original = locator.waitFor.bind(locator);
    let slices = 0;
    let slice: Promise<void> | undefined;
    spyOn(locator, "waitFor").mockImplementation((options) => {
      const result = original(options);
      if (options?.timeout !== undefined) {
        slices++;
        slice = result;
      }
      return result;
    });
    const start = performance.now();
    const error = await waitFor(locator).catch((error: unknown) => error);
    const elapsed = performance.now() - start;
    expect(error).toBeInstanceOf(errors.TimeoutError);
    expect(String(error)).toContain("Timeout 150ms exceeded");
    expect(elapsed).toBeGreaterThanOrEqual(125);
    expect(elapsed).toBeLessThan(1000);
    await slice?.catch(() => undefined);
    expect(slices).toBeLessThanOrEqual(1);
  } finally {
    await page.close();
  }
});

test("honours all four states, an explicit timeout, and timeout zero", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent('<button id="visible">Ready</button><button id="hidden" hidden>Waiting</button>');
    page.setDefaultTimeout(100);
    const visible = page.locator("#visible");
    const hidden = page.locator("#hidden");
    await waitFor(visible, { state: "visible" });
    await waitFor(hidden, { state: "attached" });
    await waitFor(hidden, { state: "hidden" });
    const error = await waitFor(hidden, { state: "visible", timeout: 220 }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(errors.TimeoutError);
    expect(String(error)).toContain("Timeout 220ms exceeded");

    await page.evaluate(() => {
      setTimeout(() => document.querySelector("#visible")!.remove(), 180);
    });
    await waitFor(visible, { state: "detached", timeout: 0 });
    expect(await visible.count()).toBe(0);
  } finally {
    await page.close();
  }
});

test("surfaces a short look's strict violation immediately", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent("<button>First</button><button>Second</button>");
    const locator = page.getByRole("button");
    const original = locator.waitFor.bind(locator);
    const release = Promise.withResolvers<void>();
    const longFinished = Promise.withResolvers<void>();
    const nativeError = await original({ timeout: 2000 }).catch((error: unknown) => error);
    expect(String(nativeError)).toContain("strict mode violation");
    spyOn(locator, "waitFor").mockImplementation(async (options) => {
      if (options?.timeout === 2000) await release.promise;
      try {
        await original(options);
      } finally {
        if (options?.timeout === 2000) longFinished.resolve();
      }
    });

    // Hold the long call open so it cannot hide an error swallowed by a slice.
    const fallback = setTimeout(() => release.resolve(), 1000);
    const start = performance.now();
    try {
      const error = await waitFor(locator, { timeout: 2000 }).catch((error: unknown) => error);
      expect(String(error)).toContain("strict mode violation");
      expect(performance.now() - start).toBeLessThan(750);
    } finally {
      clearTimeout(fallback);
      release.resolve();
      await longFinished.promise;
    }
  } finally {
    await page.close();
  }
});

test("selector waits return usable handles or null on both pages and frames", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent('<button hidden>Ready</button>');
    const button = await waitForSelector(page, "button", { state: "attached", strict: true });
    expect(await button.textContent()).toBe("Ready");
    await button.dispose();
    const frame = page.mainFrame();
    expect(await waitForSelector(frame, "button", { state: "hidden" })).toBeNull();
    expect(await waitForSelector(frame, "input", { state: "detached" })).toBeNull();
    await page.locator("button").evaluate((el) => el.removeAttribute("hidden"));
    const visible = await waitForSelector(frame, "button");
    expect(await visible.isVisible()).toBe(true);
    await visible.dispose();
  } finally {
    await page.close();
  }
});
