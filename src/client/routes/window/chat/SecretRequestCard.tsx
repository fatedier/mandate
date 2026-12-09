import { useId, useState } from "react";
import { KeyRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { QUESTION_FRAME } from "@/components/QuestionCallout";
import { useEnterToSend } from "@/hooks/useEnterToSend";
import { api } from "@/lib/api-paths";
import { readJson } from "@/lib/api-json";
import { formatRelativeTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { errorText } from "@shared/error-text";
import type { SecretAnswerResponse, SecretRequestDto } from "@shared/secrets";

/** An agent's request for a secret, above the composer where a question
 *  stands: the value is typed here, never in the chat, and goes straight to
 *  its file. Once the server accepts an answer, `onSettled` lets the host take
 *  the card away immediately instead of waiting for a running turn to land its
 *  settlement row. */
export function SecretRequestCard({
  request,
  agent,
  onSettled
}: {
  request: SecretRequestDto;
  agent: string;
  onSettled?: (requestId: string) => void;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState<"save" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const headingId = useId();
  const send = async (answer: { value: string } | { decline: true }) => {
    if (busy) return;
    if ("value" in answer && !answer.value.trim()) return;
    setBusy("value" in answer ? "save" : "decline");
    setError(null);
    try {
      await readJson<SecretAnswerResponse>(await fetch(api.secretRequest(request.requestId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(answer)
      }));
      setValue("");
      onSettled?.(request.requestId);
    } catch (err) {
      setError(errorText(err));
      setBusy(null);
    }
  };
  const enter = useEnterToSend(() => { void send({ value }); });
  const replaced = request.replaces ? formatRelativeTime(request.replacesUpdatedAt) : "";
  return (
    <div
      data-slot="secret-request"
      data-request-id={request.requestId}
      role="region"
      aria-labelledby={headingId}
      className={cn("flex min-w-0 flex-col rounded-xl px-4 py-3", QUESTION_FRAME)}
    >
      <div className="flex min-w-0 items-center gap-2">
        <KeyRound className="size-4 shrink-0 text-status-input-fg" aria-hidden />
        <span id={headingId} className="min-w-0 flex-1 truncate text-xs font-semibold text-status-input-fg">{agent} asks for a secret</span>
      </div>
      <div className="mt-1.5 flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
        <span data-slot="secret-request-name" className="min-w-0 font-mono text-sm font-semibold break-all text-foreground">{request.name}</span>
        {request.for && <span className="min-w-0 text-sm text-muted-foreground [overflow-wrap:anywhere]">{request.for}</span>}
      </div>
      {request.why && <p className="mt-1 text-sm whitespace-pre-wrap text-foreground/90 [overflow-wrap:anywhere]">{request.why}</p>}
      {replaced && (
        <p data-slot="secret-request-replaces" className="mt-1.5 text-xs text-status-input-fg">
          Replaces the saved value, changed {replaced}.
        </p>
      )}
      <div className="mt-2.5 flex min-w-0 items-end gap-2 max-sm:flex-wrap">
        <textarea
          rows={1}
          value={value}
          data-slot="secret-request-value"
          aria-label="Paste or type the value"
          placeholder="Paste or type the value"
          readOnly={busy !== null}
          autoCapitalize="none"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => { setValue(e.target.value); setError(null); }}
          {...enter.textareaProps}
          // Masked as a password field is, yet a key of many lines fits.
          className="max-h-32 min-h-9 min-w-0 flex-1 resize-none rounded-md border border-border-soft bg-background/50 px-2.5 py-[7px] font-mono text-sm leading-5 [-webkit-text-security:disc] placeholder:font-sans placeholder:text-faint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 read-only:opacity-60 max-sm:basis-full pointer-coarse:min-h-11"
        />
        <Button
          type="button"
          size="sm"
          data-slot="secret-request-save"
          aria-disabled={busy !== null || !value.trim() || undefined}
          onClick={() => { void send({ value }); }}
          className="h-9 shrink-0 text-xs font-semibold aria-disabled:pointer-events-none aria-disabled:opacity-50 max-sm:flex-1 pointer-coarse:h-11"
        >
          {busy === "save" ? "Saving…" : "Save"}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-slot="secret-request-decline"
          aria-disabled={busy !== null || undefined}
          onClick={() => { void send({ decline: true }); }}
          className="h-9 shrink-0 text-xs text-muted-foreground aria-disabled:pointer-events-none aria-disabled:opacity-50 max-sm:flex-1 pointer-coarse:h-11"
        >
          Decline
        </Button>
      </div>
      {error && <p role="alert" className="mt-1.5 text-xs text-destructive">{error}</p>}
      <p className="mt-2 text-2xs text-faint">
        Saved as a file in <span className="font-mono">{request.dir}/</span>, not in the chat. Agents' commands can read it, so an agent could still print it.
      </p>
    </div>
  );
}
