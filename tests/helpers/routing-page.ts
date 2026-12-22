import { act } from "react";
import { settle } from "./mount.js";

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

/** Readers & interaction helpers for Settings › Routing (Plan A split/drill-down). */
export function routingPage(root: () => ParentNode) {
  const lane = (route: string) => root().querySelector<HTMLElement>(`[data-route="${route}"]`)!;
  const cards = (route: string) => Array.from(lane(route).querySelectorAll<HTMLButtonElement>("[data-step]"));
  const titlesOf = (route: string) => cards(route).map((card) => card.getAttribute("title"));
  const picker = () => document.querySelector<HTMLElement>('[data-slot="route-model-picker"]');
  const pickerOptions = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[data-slot="route-model-picker"] [role="option"]'));
  const menuRadios = () => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'));
  const menuItems = () => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
  const button = (scope: ParentNode | null, text: string) =>
    Array.from(scope?.querySelectorAll<HTMLButtonElement>("button") ?? []).find((b) => b.textContent?.trim() === text);
  const trigger = (route: string) =>
    lane(route).querySelector<HTMLButtonElement>('[data-slot="section-header"] [data-slot="compound-trigger"]') ??
    lane(route).querySelector<HTMLButtonElement>('[data-slot="section-header"] [data-slot="choose-model-btn"]') ??
    lane(route).querySelector<HTMLButtonElement>('[data-slot="judgement-mode"] [data-mode="custom"]') ??
    lane(route).querySelector<HTMLButtonElement>("[data-step]") ??
    lane(route).querySelector<HTMLButtonElement>("[data-add-step]")!;
  const summary = (route: string) =>
    lane(route).querySelector('[data-slot="section-header"] [data-slot="section-summary"]')?.textContent ?? null;
  const judgementMode = () =>
    lane("judgementLlm").querySelector<HTMLButtonElement>('[data-slot="judgement-mode"] [aria-pressed="true"]')?.getAttribute("data-mode") ?? null;
  const judgementModeButton = (mode: "off" | "follow-fast" | "custom") =>
    lane("judgementLlm").querySelector<HTMLButtonElement>(`[data-slot="judgement-mode"] [data-mode="${mode}"]`)!;
  const toast = () => document.querySelector<HTMLElement>('[data-slot="routing-toast"]');
  const railItem = (groupId: string) =>
    root().querySelector<HTMLButtonElement>(`[data-routing-item="${groupId}"]`);

  /** Navigates to the owning top-level Routing group (`default`, `worker`,
   *  `dream`, `fast`, `judgements`), returning to the stacked overview first
   *  when another group's detail page is currently shown. */
  async function openGroup(route: string) {
    const groupId = GROUP_OF[route] ?? route;
    // Already showing this group's main view (not drilled into a child role).
    if (
      root().querySelector(`[data-route="${groupId}"]`) &&
      !(groupId !== "judgements" && root().querySelector('[data-slot="routing-back-bar"]')?.textContent?.trim() !== "Routing" && root().querySelector('[data-slot="routing-back-bar"]') !== null)
    ) {
      return;
    }
    // If on a child role detail page, step back to its parent tier first.
    const backBtn = root().querySelector<HTMLButtonElement>('[data-slot="routing-back-bar"] button');
    if (backBtn && backBtn.textContent?.trim() !== "Routing") {
      act(() => backBtn.click());
      await settle();
      if (root().querySelector(`[data-route="${groupId}"]`)) return;
    }
    // If the rail isn't mounted (stacked detail page for a different group), return to Routing overview.
    if (!railItem(groupId)) {
      const overviewBack = root().querySelector<HTMLButtonElement>('[data-slot="routing-back-bar"] button');
      if (overviewBack) {
        act(() => overviewBack.click());
        await settle();
      }
    }
    const item = railItem(groupId);
    if (item) {
      act(() => item.click());
      await settle();
    }
  }

  /** Opens a tier's detail page (where its Role overrides are directly visible). */
  async function openNested(tierId: string) {
    await openGroup(tierId);
  }

  /** Opens a route's chain view: navigates to the owning group, and for a
   *  customized nested role drills into its chain page via `data-role-open`. */
  async function openLane(route: string) {
    await openGroup(route);
    if (NESTED_ROLES.has(route)) {
      const openRole = root().querySelector<HTMLButtonElement>(`[data-role-open="${route}"]`);
      if (openRole) {
        act(() => openRole.click());
        await settle();
      }
    }
  }

  async function openTrigger(route: string) {
    await openGroup(route);
    act(() => trigger(route).click());
    await settle();
  }

  return {
    lane,
    cards,
    titlesOf,
    picker,
    pickerOptions,
    menuRadios,
    menuItems,
    button,
    trigger,
    railItem,
    openGroup,
    openNested,
    openLane,
    openTrigger,
    summary,
    judgementMode,
    judgementModeButton,
    toast
  };
}
