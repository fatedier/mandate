import { expect, test } from "bun:test";
import type { BrowserContextOptions } from "playwright";
import { startWorkspaceFixture } from "./helpers/workspace-fixture";
import { settle } from "./helpers/settle";
import { browserForFile } from "./helpers/browser";
import { waitFor } from "./helpers/wait.js";

// Standard pinned nav rows (Tasks, Desk, On duty) share one alignment: on the
// desktop sidebar (expanded or collapsed) and in the phone's drawer their icon
// and label line up at the same size and height, resting rows share one weight
// and colour, and the current row takes the same active fill and weight.
const browser = browserForFile();

const PHONE: BrowserContextOptions = { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true };
const DESKTOP: BrowserContextOptions = { viewport: { width: 1440, height: 900 } };

/** Each row's icon left, label left, font size, height, and its look:
 *  weight, colour, fill. */
const rows = () => [...document.querySelectorAll<HTMLButtonElement>('nav button[data-slot="tasks-nav"], nav button[data-slot="desk-nav"], nav button[data-slot="on-duty-nav"]')]
  .filter((a) => a.getBoundingClientRect().width > 0)
  .map((a) => {
    const label = [...a.querySelectorAll("*"), a].flatMap((el) => [...el.childNodes]).find((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim())!;
    const range = document.createRange();
    range.selectNodeContents(label);
    return {
      name: label.textContent!.trim(),
      icon: Math.round(a.querySelector("svg")!.getBoundingClientRect().left),
      text: Math.round(range.getBoundingClientRect().left),
      font: getComputedStyle(label.parentElement!).fontSize,
      height: Math.round(a.getBoundingClientRect().height),
      weight: getComputedStyle(a).fontWeight,
      color: getComputedStyle(a).color,
      fill: getComputedStyle(a).backgroundColor,
      current: a.getAttribute("aria-current") === "page"
    };
  });

for (const [where, device] of [["the phone's drawer", PHONE], ["the desktop sidebar", DESKTOP]] as const) {
  test(`in ${where} Tasks lines up with the rows under it`, async () => {
    const fixture = startWorkspaceFixture();
    const context = await browser.newContext(device);
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      await page.goto(`${fixture.baseUrl}/duty`);
      if (device === PHONE) await page.getByRole("button", { name: "Open navigation" }).tap();
      await waitFor(page.locator('nav button[data-slot="tasks-nav"]').first());
      await settle(page);
      const [first, ...rest] = await page.evaluate(rows);
      expect(first!.name).toBe("Tasks");
      expect(rest.length).toBe(2);
      for (const row of rest) {
        expect({ icon: first!.icon, text: first!.text, font: first!.font, height: first!.height })
          .toEqual({ icon: row.icon, text: row.text, font: row.font, height: row.height });
      }
      // On Duty: Tasks rests like Desk; On duty is the current one.
      const resting = rest.find((row) => !row.current)!;
      const current = rest.find((row) => row.current)!;
      expect({ color: first!.color, fill: first!.fill, weight: first!.weight })
        .toEqual({ color: resting.color, fill: resting.fill, weight: resting.weight });
      expect(current.weight).not.toBe(resting.weight);
      // On Tasks, Tasks is the current one, filled and weighted as On duty was.
      await page.goto(`${fixture.baseUrl}/tasks`);
      if (device === PHONE) await page.getByRole("button", { name: "Open navigation" }).tap();
      await waitFor(page.locator('nav button[data-slot="tasks-nav"][aria-current="page"]').first());
      await settle(page);
      const [tasksRow] = await page.evaluate(rows);
      expect({ color: tasksRow!.color, fill: tasksRow!.fill, weight: tasksRow!.weight })
        .toEqual({ color: current.color, fill: current.fill, weight: current.weight });
    } finally {
      await context.close();
      fixture.stop();
    }
  }, 30_000);
}

test("in the collapsed desktop sidebar Tasks's icon rests like the others", async () => {
  const fixture = startWorkspaceFixture();
  const context = await browser.newContext(DESKTOP);
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(`${fixture.baseUrl}/duty`);
    await page.getByRole("button", { name: "Collapse sidebar" }).click();
    await waitFor(page.locator('nav button[aria-label="Tasks"]'));
    const colors = await page.evaluate(() => {
      const icon = (selector: string) => getComputedStyle(document.querySelector(selector)!).color;
      return { tasks: icon('nav button[aria-label="Tasks"]'), desk: icon('nav button[aria-label="Desk"]') };
    });
    expect(colors.tasks).toBe(colors.desk);
  } finally {
    await context.close();
    fixture.stop();
  }
}, 30_000);
