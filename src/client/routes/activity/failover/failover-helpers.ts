import type {
  ActivityThreadLinkDto,
  ModelFailoverEventDto,
  ModelStatusDto,
  StickyFallbackThreadDto
} from "@shared/api/activity";
import { formatCalendarDate, formatClockMinutes } from "@/lib/format";
import { threadHref } from "@/lib/worker-href";

/** Switch `Threads on fallback` from direct inline rows to per-model summary + Inspect modal at this count. */
export const FALLBACK_SUMMARY_THRESHOLD = 5;

const CANONICAL_ROUTE_ORDER = [
  "Personal",
  "Manager",
  "Worker",
  "Fast tasks",
  "Page",
  "Dream",
  "Extraction",
  "Voice",
  "Judgement",
  "Decision"
] as const;

const ROUTE_ORDER_RANK = new Map<string, number>(
  CANONICAL_ROUTE_ORDER.map((name, idx) => [name, idx])
);

const ROUTE_STEP_RE = /^(.+?)\s+#(\d+)$/;

export interface FailoverRouteChain {
  name: string;
  steps: Array<{ position: number; model: ModelStatusDto }>;
}

export interface StickyModelGroup {
  toRef: string;
  toLabel: string;
  items: StickyFallbackThreadDto[];
}

export function hrefForLink(link: ActivityThreadLinkDto | null): string | null {
  if (!link) return null;
  if (link.to === "agent") return "/agent";
  if (link.to === "thread") return threadHref(link.threadId);
  return `${threadHref(link.threadId)}?worker=${encodeURIComponent(link.workerId)}`;
}

/** Reconstructs ordered route chains (`Personal`, `Manager`, …) from `ModelStatusDto.routes` (`"<Route> #<Pos>"`). */
export function buildRouteChains(models: readonly ModelStatusDto[]): FailoverRouteChain[] {
  const byRoute = new Map<string, Array<{ position: number; model: ModelStatusDto }>>();
  const firstSeenOrder = new Map<string, number>();
  let seenSeq = 0;

  for (const model of models) {
    for (const raw of model.routes) {
      const match = ROUTE_STEP_RE.exec(raw.trim());
      if (!match) continue;
      const routeName = match[1]!;
      const position = Number(match[2]!);
      if (!Number.isFinite(position)) continue;
      if (!firstSeenOrder.has(routeName)) {
        firstSeenOrder.set(routeName, seenSeq++);
      }
      const list = byRoute.get(routeName) ?? [];
      list.push({ position, model });
      byRoute.set(routeName, list);
    }
  }

  return [...byRoute.entries()]
    .sort(([a], [b]) => {
      const rankA = ROUTE_ORDER_RANK.get(a);
      const rankB = ROUTE_ORDER_RANK.get(b);
      if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
      if (rankA !== undefined) return -1;
      if (rankB !== undefined) return 1;
      return (firstSeenOrder.get(a) ?? 0) - (firstSeenOrder.get(b) ?? 0);
    })
    .map(([name, steps]) => ({
      name,
      steps: [...steps].sort((a, b) => a.position - b.position)
    }));
}

/** Groups sticky fallback threads by target fallback model, largest group first. */
export function groupStickyByTarget(items: readonly StickyFallbackThreadDto[]): StickyModelGroup[] {
  const map = new Map<string, StickyModelGroup>();
  for (const item of items) {
    let group = map.get(item.toRef);
    if (!group) {
      group = { toRef: item.toRef, toLabel: item.toLabel, items: [] };
      map.set(item.toRef, group);
    }
    group.items.push(item);
  }
  return [...map.values()].sort((a, b) => b.items.length - a.items.length);
}

/** Formats remaining pause cooldown in compact ops units (`28m`, `14h`, `2d 3h`). */
export function formatRemaining(untilIso: string | undefined, nowMs: number): string {
  if (!untilIso) return "";
  const target = Date.parse(untilIso);
  if (!Number.isFinite(target)) return "";
  const diffMs = target - nowMs;
  if (diffMs <= 0) return "unlocking soon";
  const mins = Math.max(1, Math.ceil(diffMs / 60_000));
  if (mins >= 24 * 60) {
    const days = Math.floor(mins / (24 * 60));
    const hours = Math.floor((mins % (24 * 60)) / 60);
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (mins >= 60) {
    const hours = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem > 0 ? `${hours}h ${rem}m` : `${hours}h`;
  }
  return `${mins}m`;
}

function localDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Returns a local calendar day key and human label (`Today`, `Yesterday`, or `Dec 17`). */
export function formatDayGroup(timestamp: string, nowMs: number): { key: string; label: string } {
  const ms = Date.parse(timestamp);
  if (!Number.isFinite(ms)) return { key: "", label: "" };
  const date = new Date(ms);
  const key = localDayKey(date);
  const today = new Date(nowMs);
  if (key === localDayKey(today)) {
    return { key, label: "Today" };
  }
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (key === localDayKey(yesterday)) {
    return { key, label: "Yesterday" };
  }
  return { key, label: formatCalendarDate(ms, nowMs) };
}

/** Formats a sticky thread's timestamp cleanly (`Today 17:26`, `Yesterday 21:27`, `Dec 17 · 21:27`). */
export function formatStickySince(timestamp: string, nowMs: number): string {
  const clock = formatClockMinutes(timestamp);
  if (!clock) return "";
  const day = formatDayGroup(timestamp, nowMs);
  if (!day.label) return clock;
  if (day.label === "Today" || day.label === "Yesterday") {
    return `${day.label} ${clock}`;
  }
  return `${day.label} · ${clock}`;
}

/** Joins `reason` and `detail`, dropping `detail` when `reason` already contains it. */
export function dedupeEventSub(reason: string | null | undefined, detail: string | null | undefined): string {
  const r = reason?.trim() ?? "";
  const d = detail?.trim() ?? "";
  if (!r && !d) return "";
  if (!d) return r;
  if (!r) return d;
  if (r.toLowerCase().includes(d.toLowerCase())) return r;
  return `${r} · ${d}`;
}

export interface CollapsedFailoverEvent {
  id: string;
  day: { key: string; label: string };
  primary: ModelFailoverEventDto;
  items: ModelFailoverEventDto[];
}

function linkIdentity(link: ActivityThreadLinkDto | null): string {
  if (!link) return "";
  if (link.to === "agent") return "agent";
  if (link.to === "thread") return `thread:${link.threadId}`;
  return `worker:${link.threadId}:${link.workerId}`;
}

function normalizeCollapseDetail(ev: ModelFailoverEventDto): string {
  const detail = ev.detail?.trim() ?? "";
  if (!detail) return "";
  if (ev.kind === "paused" && ev.pauseKind === "quota") {
    // Restart-recorded quota pauses recompute cooldown from resetAt - now, so drop the ticking minutes.
    return detail
      .split("·")
      .map((part) => part.trim())
      .filter((part) => part !== "" && !/^\d+m cooldown$/i.test(part))
      .join(" · ");
  }
  return detail;
}

function normalizeCollapseReason(ev: ModelFailoverEventDto): string {
  const reason = ev.reason.trim();
  if (ev.kind === "paused" && ev.pauseKind === "quota") {
    // Treat ticking quota readings (e.g. 11% -> 10% < 15%) on the same window as the same pause episode.
    return reason.replace(/\b\d+(?:\.\d+)?%/g, "%");
  }
  return reason;
}

/** Collapses repeated same-day failover events (same kind, route, thread scope,
 *  and reason/detail) without merging across an opposing lifecycle transition
 *  for that model or thread. Preserves newest-first display order. */
export function collapseFailoverEvents(
  events: readonly ModelFailoverEventDto[],
  nowMs: number,
  opts?: { collapseSwitches?: boolean }
): CollapsedFailoverEvent[] {
  const collapseSwitches = opts?.collapseSwitches ?? true;
  const out: CollapsedFailoverEvent[] = [];
  let currentDayKey = "";
  const openBySig = new Map<string, CollapsedFailoverEvent>();
  const openKeysByModel = new Map<string, Set<string>>();
  const openKeysByScope = new Map<string, Set<string>>();

  const closeMatching = (
    bucket: Map<string, Set<string>>,
    bucketKey: string,
    predicate: (entry: CollapsedFailoverEvent) => boolean
  ) => {
    const keys = bucket.get(bucketKey);
    if (!keys) return;
    for (const sig of [...keys]) {
      const entry = openBySig.get(sig);
      if (!entry || predicate(entry)) {
        openBySig.delete(sig);
        keys.delete(sig);
      }
    }
    if (keys.size === 0) bucket.delete(bucketKey);
  };

  for (const ev of events) {
    const day = formatDayGroup(ev.createdAt, nowMs);
    if (day.key !== currentDayKey) {
      currentDayKey = day.key;
      openBySig.clear();
      openKeysByModel.clear();
      openKeysByScope.clear();
    }

    const isPause = ev.kind === "paused" || ev.kind === "extended";
    const isRecovery = ev.kind === "resumed" || ev.kind === "recovered";
    if (isPause) {
      closeMatching(
        openKeysByModel,
        ev.modelRef,
        (entry) => entry.primary.kind === "resumed" || entry.primary.kind === "recovered"
      );
    } else if (isRecovery) {
      closeMatching(
        openKeysByModel,
        ev.modelRef,
        (entry) => entry.primary.kind === "paused" || entry.primary.kind === "extended"
      );
    }

    const isSwitchGroup = ev.kind === "switch" || ev.kind === "return";
    if (isSwitchGroup && !collapseSwitches) {
      out.push({ id: ev.id, day, primary: ev, items: [ev] });
      continue;
    }

    const scopeKey = ev.scopeId
      ? `scope:${ev.scopeId}`
      : `${linkIdentity(ev.link)}::${ev.scopeLabel ?? ""}`;
    if (isSwitchGroup) {
      closeMatching(
        openKeysByScope,
        scopeKey,
        (entry) =>
          entry.primary.kind !== ev.kind ||
          (entry.primary.fromRef ?? "") !== (ev.fromRef ?? "") ||
          entry.primary.modelRef !== ev.modelRef
      );
    }

    const sub = dedupeEventSub(normalizeCollapseReason(ev), normalizeCollapseDetail(ev));
    const sig = [
      day.key,
      ev.kind,
      ev.pauseKind ?? "",
      ev.fromRef ?? "",
      ev.modelRef,
      scopeKey,
      sub
    ].join("\0");

    const existing = openBySig.get(sig);
    if (existing) {
      existing.items.push(ev);
      continue;
    }

    const entry: CollapsedFailoverEvent = {
      id: ev.id,
      day,
      primary: ev,
      items: [ev]
    };
    out.push(entry);
    openBySig.set(sig, entry);

    let modelKeys = openKeysByModel.get(ev.modelRef);
    if (!modelKeys) {
      modelKeys = new Set();
      openKeysByModel.set(ev.modelRef, modelKeys);
    }
    modelKeys.add(sig);

    if (ev.kind === "switch" || ev.kind === "return") {
      let scopeKeys = openKeysByScope.get(scopeKey);
      if (!scopeKeys) {
        scopeKeys = new Set();
        openKeysByScope.set(scopeKey, scopeKeys);
      }
      scopeKeys.add(sig);
    }
  }

  return out;
}
