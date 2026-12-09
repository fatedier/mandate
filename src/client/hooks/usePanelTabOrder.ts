import { useEffect, useRef } from "react";
import { completeOrder, movedOrder, reconciledOrder, withTabBack } from "@/lib/panel-tabs";

export interface UsePanelTabOrderOptions {
  /** Scope key (e.g. threadId) so switching panels re-reconciles. */
  scopeKey?: string;
  /** Current saved drag order from the panel store, if the user has ever dragged. */
  order: readonly string[] | undefined;
  /** Every tab currently in the panel (including hidden phone/sheet tabs), in row order. */
  present: readonly string[];
  /** Server-managed tabs as `[tabId, createdAtIso]` so unseen arrivals join in creation order. */
  serverCreated: ReadonlyArray<readonly [id: string, createdAt: string]>;
  /** True while a server tab's list is still loading so it neither drops nor joins early. */
  waiting: (id: string) => boolean;
  /** Key reflecting when server tab lists have finished loading. */
  readyKey: string;
  /** Imperatively reads the latest saved order from the store. */
  readOrder: () => readonly string[] | undefined;
  /** Persists a user-initiated order change (drag or Reopen). */
  setTabOrder: (order: string[]) => void;
  /** Silently updates the saved order as tabs come and go. */
  keepTabOrder: (order: string[]) => void;
}

/**
 * Reconciles a right panel's persisted tab order against arriving/leaving tabs
 * and exposes drag-reorder and Reopen placement callbacks.
 */
export function usePanelTabOrder({
  scopeKey,
  order,
  present,
  serverCreated,
  waiting,
  readyKey,
  readOrder,
  setTabOrder,
  keepTabOrder
}: UsePanelTabOrderOptions) {
  const presentKey = present.join("\n");
  const orderKey = order?.join("\n");
  const cameKey = serverCreated.map(([id, at]) => `${id}\t${at}`).join("\n");

  const latest = useRef({ waiting, readOrder, keepTabOrder });
  useEffect(() => {
    latest.current = { waiting, readOrder, keepTabOrder };
  });

  useEffect(() => {
    const saved = latest.current.readOrder();
    if (!saved) return;
    const came = new Map(
      cameKey
        ? cameKey.split("\n").map((line) => {
            const [id, at] = line.split("\t");
            return [id!, Date.parse(at!)] as const;
          })
        : []
    );
    const next = reconciledOrder(
      saved,
      presentKey ? presentKey.split("\n") : [],
      (id) => came.get(id) ?? Infinity,
      latest.current.waiting
    );
    if (next.join("\n") !== saved.join("\n")) latest.current.keepTabOrder(next);
  }, [scopeKey, presentKey, orderKey, cameKey, readyKey]);

  const reorder = (id: string, overId: string) => {
    setTabOrder(movedOrder(completeOrder(order, present), id, overId));
  };

  const placeBack = (id: string, after: string | null) => {
    const saved = readOrder();
    if (saved) setTabOrder(withTabBack(saved.filter((x) => x !== id), id, after));
  };

  return { reorder, placeBack };
}
