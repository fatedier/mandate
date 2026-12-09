import type { z } from "zod";
import type { ToolDefinition } from "../tool-registry.js";
import type { AgentAlarmManager, AlarmRecord } from "../agent-alarm-manager.js";
import { errorText } from "../../../../shared/error-text.js";
import { alarmsParams } from "./alarm-tools-schema.js";

interface ScheduleWakeResult {
  alarmId: string;
  fireAt: string;
}

interface AlarmSummary {
  alarmId: string;
  fireAt: string;
  status: AlarmRecord["status"];
  note: string;
  firedAt?: string;
}

interface CancelAlarmResult {
  ok: true;
  alarmId: string;
  status: AlarmRecord["status"];
}

export type AlarmsToolResult =
  | ScheduleWakeResult
  | { alarms: AlarmSummary[] }
  | CancelAlarmResult
  | { error: string };

const DESCRIPTION = [
  "Schedule, list, or cancel future wake alarms on YOUR OWN thread (persistent across server restarts). Actions:",
  "- schedule: schedule a future wake of your own thread (`when`, `note`). Use for 'check back in N minutes' or 'follow up after the build' patterns — when the alarm fires, you are woken with the note attached so future-you knows what to do. To wait for something to change — a pane, a PR, a CI run — use `monitor` instead of scheduling wakes to check.",
  "- list: list alarms scheduled on your own thread (optional `includeFired`, default false returns pending alarms only).",
  "- cancel: cancel a pending alarm on your own thread by `alarmId`. Already-fired alarms are unchanged."
].join("\n");

const exactGiven = (value: string | null | undefined): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

export function buildAlarmTools(manager: AgentAlarmManager): ToolDefinition[] {
  const alarmsTool: ToolDefinition<z.infer<typeof alarmsParams>, AlarmsToolResult> = {
    name: "alarms",
    description: DESCRIPTION,
    parameters: alarmsParams,
    handler: async (input, ctx) => {
      switch (input.action) {
        case "schedule": {
          const when = exactGiven(input.when);
          if (!when) throw new Error("when is required for action 'schedule'");
          const note = exactGiven(input.note);
          if (!note) throw new Error("note is required for action 'schedule'");
          try {
            const alarm = manager.schedule({
              threadId: ctx.threadId,
              when,
              note
            });
            return {
              alarmId: alarm.id,
              fireAt: alarm.fireAt
            };
          } catch (err) {
            return { error: errorText(err) };
          }
        }
        case "list":
          return {
            alarms: manager
              .list(ctx.threadId, { includeFired: input.includeFired ?? false })
              .map(alarmSummary)
          };
        case "cancel": {
          const alarmId = exactGiven(input.alarmId);
          if (!alarmId) throw new Error("alarmId is required for action 'cancel'");
          const result = manager.cancel(alarmId, ctx.threadId);
          if (!result) return { error: `alarm not found: ${alarmId}` };
          return {
            ok: true,
            alarmId: result.id,
            status: result.status
          };
        }
      }
    }
  };
  return [alarmsTool];
}

function alarmSummary(alarm: AlarmRecord): AlarmSummary {
  return {
    alarmId: alarm.id,
    fireAt: alarm.fireAt,
    status: alarm.status,
    note: alarm.note,
    ...(alarm.firedAt ? { firedAt: alarm.firedAt } : {})
  };
}
