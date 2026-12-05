import type { CacheSealPauseDto } from "@shared/api-contracts";
import { shortModelName } from "../activity-model";
import { cacheSealPauseNote } from "../ledger-copy";
import type { SummaryModelFilter } from "../useActivitySummary";

function matchesFilter(pause: CacheSealPauseDto, filter: SummaryModelFilter): boolean {
  if (pause.model !== filter.model && shortModelName(pause.model) !== shortModelName(filter.model)) {
    return false;
  }
  if (filter.provider !== null && pause.connection !== undefined) {
    return pause.connection === filter.provider;
  }
  return true;
}

/** Quiet amber banner lines for models whose cache seal is currently paused.
 *  Renders nothing when no seals are paused (or none match the active model). */
export function SealPauseNotes({
  pauses,
  modelFilter = null
}: {
  pauses: readonly CacheSealPauseDto[];
  modelFilter?: SummaryModelFilter | null;
}) {
  const relevant = modelFilter
    ? pauses.filter((pause) => matchesFilter(pause, modelFilter))
    : pauses;
  if (relevant.length === 0) return null;
  return (
    <div className="border-b border-border-soft bg-amber/5 px-3.5 py-2">
      {relevant.map((pause, index) => (
        <p key={`${index}-${pause.connection ?? ""}-${pause.model}`} data-slot="cache-seal-paused" className="text-2xs text-amber">
          {cacheSealPauseNote(pause)}
        </p>
      ))}
    </div>
  );
}
