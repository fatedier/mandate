import type { ModelKind } from "@shared/settings";

export type ModelKindFilter = "all" | "chat" | ModelKind;

export interface ModelKindCounts {
  all: number;
  chat: number;
  decision: number;
  embedding: number;
}

export function countModelKinds(items: ReadonlyArray<{ kind?: string }>): ModelKindCounts {
  let chat = 0;
  let decision = 0;
  let embedding = 0;
  for (const item of items) {
    if (item.kind === "decision") decision += 1;
    else if (item.kind === "embedding") embedding += 1;
    else chat += 1;
  }
  return { all: items.length, chat, decision, embedding };
}

/** Falls back to "all" when the selected filter currently matches 0 items. */
export function resolveModelKindFilter(filter: ModelKindFilter, counts: ModelKindCounts): ModelKindFilter {
  if (filter === "all") return "all";
  return counts[filter] > 0 ? filter : "all";
}

export function matchesModelKindFilter(kind: string | undefined, filter: ModelKindFilter): boolean {
  if (filter === "all") return true;
  if (filter === "chat") return kind !== "decision" && kind !== "embedding";
  return kind === filter;
}
