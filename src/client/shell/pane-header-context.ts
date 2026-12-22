import { createContext, useContext } from "react";
import { PageShownContext } from "@/lib/page-shown";

/** The context behind the pane-header slot components. Kept in a .ts module
 *  (no JSX) so the hook can live apart from the components in
 *  pane-header-slots.tsx, which keeps that file fast-refresh safe. */

export type SlotNode = HTMLElement | null;

interface PaneHeaderSlots {
  title: SlotNode;
  actions: SlotNode;
  titleClaims: number;
  setTitle: (node: SlotNode) => void;
  setActions: (node: SlotNode) => void;
  claimTitle: () => () => void;
  /** A chat pane's own header (ChatPaneHeader): while one is mounted the
   *  shell's band is not drawn, and a route's title and actions land here. */
  hostTitle: SlotNode;
  hostActions: SlotNode;
  hosts: number;
  setHostTitle: (node: SlotNode) => void;
  setHostActions: (node: SlotNode) => void;
  claimHost: () => () => void;
}

export const PaneHeaderSlotsContext = createContext<PaneHeaderSlots>({
  title: null,
  actions: null,
  titleClaims: 0,
  setTitle: () => {},
  setActions: () => {},
  claimTitle: () => () => {},
  hostTitle: null,
  hostActions: null,
  hosts: 0,
  setHostTitle: () => {},
  setHostActions: () => {},
  claimHost: () => () => {}
});

export function usePaneTitleClaimed(): boolean {
  return useContext(PaneHeaderSlotsContext).titleClaims > 0;
}

/** A chat pane holds the page's header, so the band over a panel beside it
 *  is the panel's: its tab row takes the band's height and drags the window. */
export function usePaneHeaderHosted(): boolean {
  return useContext(PaneHeaderSlotsContext).hosts > 0;
}

/** Whether a pane header title target is currently mounted for portaling. */
export function useHasPaneHeaderTitleSlot(): boolean {
  const { title, hostTitle, hosts } = useContext(PaneHeaderSlotsContext);
  const shown = useContext(PageShownContext);
  return shown && Boolean(hosts > 0 ? hostTitle : title);
}

/** Whether a pane header actions target is currently mounted for portaling. */
export function useHasPaneHeaderActionsSlot(): boolean {
  const { actions, hostActions, hosts } = useContext(PaneHeaderSlotsContext);
  const shown = useContext(PageShownContext);
  return shown && Boolean(hosts > 0 ? hostActions : actions);
}
