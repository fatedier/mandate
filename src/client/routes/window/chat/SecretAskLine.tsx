import { KeyRound } from "lucide-react";
import type { SecretRequestState } from "@shared/secrets";
import { cn } from "@/lib/utils";

const STATE_WORD: Record<Exclude<SecretRequestState, "open">, string> = {
  saved: "Saved",
  replaced: "Replaced",
  declined: "Declined",
  withdrawn: "Withdrawn"
};

/** Where an agent asked for a secret: one quiet line. In the status colour
 *  while it waits (its card stands above the composer); then how it ended,
 *  in words. The value is never here: the card wrote it to the file. */
export function SecretAskLine({ requestId, name, state }: { requestId: string; name: string; state: SecretRequestState }) {
  const open = state === "open";
  const settled = open ? null : STATE_WORD[state];
  return (
    <p
      data-slot="secret-ask-line"
      data-state={state}
      data-request-id={requestId}
      title={name}
      className="flex h-6 min-w-0 items-center gap-2 rounded-sm px-1 text-2xs text-faint"
    >
      <KeyRound aria-hidden className={cn("size-3.5 shrink-0", open && "text-status-input-fg")} />
      <span className={cn("shrink-0 font-medium", open ? "text-status-input-fg" : "text-chrome")}>Asked for secret</span>
      <span data-slot="secret-ask-name" className="min-w-0 truncate font-mono text-foreground/80">{name}</span>
      {settled && (
        <span data-slot="secret-ask-state" className={cn("shrink-0", (state === "saved" || state === "replaced") && "text-live")}>
          · {settled}
        </span>
      )}
    </p>
  );
}
