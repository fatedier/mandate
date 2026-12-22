import type { z } from "zod";
import type { ToolDefinition } from "../../agent/tool-registry.js";
import { parseDurationMs } from "../../../../shared/duration-short.js";
import type { CreateScheduleInput, ScheduleManager, UpdateScheduleInput } from "../schedule-manager.js";
import { schedulesParams } from "./schedule-tools-schema.js";

// The tool's description is fixed wording the model reads: change it deliberately.

export interface ScheduleToolsDeps {
  schedules: Pick<ScheduleManager, "create" | "update" | "pause" | "resume" | "runNow" | "delete" | "list">;
  threadTitle: (threadId: string) => string | null;
}

type Refused = { error: string };

/** The personal agent's tool for schedules: only it has it (Voice and
 *  side-chats narrow it to `list` only). */
export function buildScheduleTools(deps: ScheduleToolsDeps): ToolDefinition[] {
  const schedules: ToolDefinition<z.infer<typeof schedulesParams>, unknown> = {
    name: "schedules",
    description: [
      "Manage cron check schedules (personal agent only). Each cron tick runs `check` without a model and wakes its duty thread only when `check` outputs `wake: true`. Actions:",
      "- `list`: status, next due time, last outcome, consecutive failures, and duty thread.",
      "- `create`: requires `name`, `cron`, `check`, `brief`, `thread`. Saves and runs a baseline first check in the background (wakes nothing; result arrives as a note; fix failures with `update`). Pass `paused: true` + `reason` to save without running.",
      "- `update`: `id` + changed fields. Keeps saved state unless `resetState: true` (next run becomes a baseline first run).",
      "- `pause` / `resume`: `id` or `all: true` (`pause` requires `reason`). Missed ticks while paused are skipped.",
      "- `run_now`: run `id`'s check immediately.",
      "- `delete`: delete `id` and its check history (reverts the thread to ordinary if it was its last schedule)."
    ].join("\n"),
    parameters: schedulesParams,
    handler: async (input) => {
      const misplaced = misplacedField(input);
      if (misplaced) return { error: misplaced };
      switch (input.action) {
        case "list":
          // One whose thread is not open yet (an older version's, at the start): none is named.
          return {
            schedules: deps.schedules.list().map((s) => (
              s.threadId
                ? { ...s, threadTitle: deps.threadTitle(s.threadId) }
                : { ...s, threadId: null, threadTitle: null }
            ))
          };
        case "create": {
          if (!given(input.name) || !given(input.cron) || !given(input.check) || !given(input.brief) || !input.thread) {
            return { error: "create needs name, cron, check, brief and thread" };
          }
          const newTitle = given(input.thread.newTitle);
          const threadId = given(input.thread.threadId);
          if (Boolean(newTitle) === Boolean(threadId)) return { error: "give exactly one of thread.newTitle and thread.threadId" };
          const timeout = timeoutOf(input.checkTimeout);
          if (typeof timeout === "object") return timeout;
          const reason = given(input.reason)?.trim();
          if (input.paused && !reason) return { error: "pause needs a reason" };
          const request: CreateScheduleInput = {
            name: input.name!, cron: input.cron!, check: input.check!, brief: input.brief!,
            ...(given(input.timezone) ? { timezone: input.timezone!.trim() } : {}),
            ...(input.level ? { level: input.level } : {}),
            ...(timeout !== undefined ? { checkTimeoutMs: timeout } : {}),
            ...(input.paused ? { pausedReason: reason! } : {}),
            thread: newTitle ? { newTitle } : { threadId: threadId! }
          };
          return deps.schedules.create(request);
        }
        case "update": {
          const id = given(input.id);
          if (!id) return { error: "give the schedule's id" };
          const timeout = timeoutOf(input.checkTimeout);
          if (typeof timeout === "object") return timeout;
          const patch: UpdateScheduleInput = {
            ...(given(input.name) ? { name: input.name! } : {}),
            ...(given(input.cron) ? { cron: input.cron! } : {}),
            ...(given(input.timezone) ? { timezone: input.timezone!.trim() } : {}),
            ...(given(input.check) ? { check: input.check! } : {}),
            ...(given(input.brief) ? { brief: input.brief! } : {}),
            ...(input.level ? { level: input.level } : {}),
            ...(timeout !== undefined ? { checkTimeoutMs: timeout } : {}),
            ...(input.resetState ? { resetState: true } : {})
          };
          return deps.schedules.update(id, patch);
        }
        case "pause": {
          const target = targetOf(input);
          if ("error" in target) return target;
          const reason = given(input.reason);
          if (!reason) return { error: "pause needs a reason" };
          const paused = deps.schedules.pause(target, reason);
          return Array.isArray(paused) ? { schedules: paused } : paused;
        }
        case "resume": {
          const target = targetOf(input);
          if ("error" in target) return target;
          const resumed = deps.schedules.resume(target);
          return Array.isArray(resumed) ? { schedules: resumed } : resumed;
        }
        case "run_now": {
          const id = given(input.id);
          return id ? deps.schedules.runNow(id) : { error: "give the schedule's id" };
        }
        case "delete": {
          const id = given(input.id);
          if (!id) return { error: "give the schedule's id" };
          return deps.schedules.delete(id) ? { deleted: true } : { error: `no such schedule: ${id}` };
        }
      }
    }
  };
  return [schedules] as ToolDefinition[];
}

/** The fields the schedule's definition is made of: create and update take them. */
const DEFINITION_FIELDS = ["name", "cron", "timezone", "check", "checkTimeout", "brief", "level"] as const;

/** A field given to an action that does not take it. A blank one, null, false,
 *  or an empty thread is a model's way of giving nothing: not a field. */
function misplacedField(input: z.infer<typeof schedulesParams>): string | null {
  const { action } = input;
  if (input.all && action !== "pause" && action !== "resume") return "all goes only with pause or resume";
  if (input.thread && (given(input.thread.newTitle) || given(input.thread.threadId)) && action !== "create") return "thread goes only with create";
  if (input.resetState && action !== "update") return "resetState goes only with update";
  if (input.paused && action !== "create") return "paused goes only with create";
  if (action !== "create" && action !== "update") {
    const field = DEFINITION_FIELDS.find((name) => given(input[name] as string | null | undefined));
    if (field) return `${field} goes only with create or update`;
  }
  return null;
}

/** A model fills a field it has no value for with "" or null: that is no value. */
function given(value: string | null | undefined): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function timeoutOf(raw: string | null | undefined): number | undefined | Refused {
  if (!given(raw)) return undefined;
  const ms = parseDurationMs(raw!);
  return ms === null ? { error: `checkTimeout: give a duration like "60s" or "5m", not "${raw}"` } : ms;
}

function targetOf(input: { id?: string | null | undefined; all?: boolean | null | undefined }): { id: string } | { all: true } | Refused {
  const id = given(input.id);
  if (input.all && id) return { error: "give either id or all: true, not both" };
  if (input.all) return { all: true };
  return id ? { id } : { error: "give the schedule's id, or all: true" };
}
