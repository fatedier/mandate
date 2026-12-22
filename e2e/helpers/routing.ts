import type { Locator, Page } from "playwright";
import { waitFor } from "./wait.js";

const GROUP_OF: Record<string, string> = {
  default: "default",
  worker: "worker",
  dream: "dream",
  fast: "fast",
  judgements: "judgements",
  decision: "judgements",
  judgementLlm: "judgements",
  personal: "default",
  manager: "default",
  voiceAssistant: "default",
  extraction: "fast",
  page: "fast"
};

const NESTED_ROLES = new Set([
  "personal",
  "manager",
  "voiceAssistant",
  "extraction",
  "page"
]);

/** Navigates to the owning Routing group (`default`, `worker`, `dream`, `fast`,
 *  or `judgements`) from either the desktop split rail or stacked mobile overview. */
export async function openGroup(page: Page, route: string, input: "click" | "tap" = "click"): Promise<void> {
  const groupId = GROUP_OF[route] ?? route;
  const targetDetail = page.locator(`[data-slot="routing-detail"] [data-route="${groupId}"]`);
  if ((await targetDetail.count()) > 0) return;

  // Step back from a child role detail page if currently drilled into one.
  const backBtn = page.locator('[data-slot="routing-back-bar"] button').first();
  if ((await backBtn.count()) > 0) {
    const backLabel = (await backBtn.textContent())?.trim() ?? "";
    if (backLabel && backLabel !== "Routing") {
      await backBtn[input]();
      await page.waitForFunction((prevLabel) => {
        const btn = document.querySelector('[data-slot="routing-back-bar"] button');
        return btn === null || btn.textContent?.trim() !== prevLabel;
      }, backLabel);
      if ((await targetDetail.count()) > 0) return;
    }
  }

  // On stacked mobile, return to the Routing overview if another group is open.
  const railItem = page.locator(`[data-routing-item="${groupId}"]`);
  if ((await railItem.count()) === 0) {
    const overviewBack = page.locator('[data-slot="routing-back-bar"] button').first();
    if ((await overviewBack.count()) > 0) {
      await overviewBack[input]();
    }
  }

  await waitFor(railItem);
  await railItem[input]();
  await waitFor(targetDetail);
}

/** Opens a tier's detail view so its Role overrides list is visible. */
export async function openNested(page: Page, tierId: string, input: "click" | "tap" = "click"): Promise<void> {
  await openGroup(page, tierId, input);
}

/** Settings › Routing: opens the owning group's detail view, and for a
 *  customized nested role drills into its chain view via `data-role-open`. */
export async function openLane(page: Page, route: string, input: "click" | "tap" = "click"): Promise<void> {
  await openGroup(page, route, input);
  if (NESTED_ROLES.has(route)) {
    const roleBtn = page.locator(`[data-role-open="${route}"]`);
    if ((await roleBtn.count()) > 0) {
      await roleBtn[input]();
      await waitFor(page.locator(`[data-slot="routing-detail"] [data-route="${route}"]`));
    }
  }
}

/** Opens the model picker for a tier, nested role, or Quick judgements row
 *  (via its compound trigger, Choose model button, Custom mode toggle, or
 *  first chain step). */
export async function openTrigger(page: Page, route: string, input: "click" | "tap" = "click"): Promise<void> {
  await openGroup(page, route, input);
  const trigger = page.locator(
    [
      `[data-route="${route}"] > [data-slot="section-header"] [data-slot="compound-trigger"]`,
      `[data-route="${route}"] > [data-slot="section-header"] [data-slot="choose-model-btn"]`,
      `[data-route="${route}"] > [data-slot="section-header"] [data-slot="judgement-mode"] [data-mode="custom"]`,
      `[data-route="${route}"] [data-step]`,
      `[data-route="${route}"] [data-add-step]`
    ].join(", ")
  ).first();
  await waitFor(trigger);
  await trigger[input]();
  await waitFor(page.locator('[data-slot="route-model-picker"]'));
  await page.waitForFunction(() => {
    const picker = document.querySelector('[data-slot="route-model-picker"]');
    return picker !== null && picker.getAnimations().length === 0;
  });
}

/** Picks a model by `data-ref` inside the open RouteModelPicker dialog/sheet. */
export async function pickModelOption(page: Page, ref: string, input: "click" | "tap" = "click"): Promise<void> {
  await waitFor(page.locator(`[data-slot="route-model-picker"] [role="option"][data-ref="${ref}"]`));
  await page.locator(`[data-slot="route-model-picker"] [role="option"][data-ref="${ref}"]`)[input]();
  await waitFor(page.locator('[data-slot="route-model-picker"]'), { state: "detached" });
}

/** Picks a special option (`follow-default`, `follow-parent`, `follow-fast`, `off`)
 *  inside the open RouteModelPicker dialog/sheet. */
export async function pickSpecialOption(page: Page, optionId: string, input: "click" | "tap" = "click"): Promise<void> {
  await waitFor(page.locator(`[data-slot="route-model-picker"] [role="option"][data-picker-option="${optionId}"]`));
  await page.locator(`[data-slot="route-model-picker"] [role="option"][data-picker-option="${optionId}"]`)[input]();
  await waitFor(page.locator('[data-slot="route-model-picker"]'), { state: "detached" });
}

/** What a route's compound trigger says it runs. */
export function laneSummary(page: Page, route: string): Locator {
  return page.locator(`[data-route="${route}"] > [data-slot="section-header"] [data-slot="section-summary"]`);
}
