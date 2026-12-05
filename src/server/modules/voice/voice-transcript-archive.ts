import * as fs from "node:fs";
import * as path from "node:path";
import type { VoiceCallDto, VoiceCallEntryDto } from "../../../shared/api/voice.js";
import { formatAgentTime } from "../../platform/time/agent-time.js";

function partsOf(at: Date | string, timeZone: string): { stamp: string; clock: string; full: string } {
  const full = formatAgentTime(at, timeZone) ?? "";
  const [, day = "", clock = ""] = full.split(" ");
  const dateObj = typeof at === "string" ? new Date(at) : at;
  const secs = Number.isNaN(dateObj.getTime()) ? "00" : String(dateObj.getSeconds()).padStart(2, "0");
  const stamp = `${day.replace(/-/g, "")}-${clock.replace(":", "")}${secs}`;
  return { stamp: stamp || "call", clock, full };
}

function formatDuration(durationMs: number): string {
  const totalSec = Math.max(0, Math.round(durationMs / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return min > 0 ? `${min}m ${sec}s` : `${sec}s`;
}

function entryHeading(entry: VoiceCallEntryDto, clock: string): string {
  const suffix = clock ? ` · ${clock}` : "";
  switch (entry.kind) {
    case "user": return `## You${suffix}`;
    case "assistant": return `## Assistant${suffix}`;
    case "tool": return `### Checked${suffix}`;
    case "handoff": return `### Sent to personal agent${suffix}`;
    case "update": return `### Update${suffix}`;
    case "notice": return `### Notice${suffix}`;
  }
}

export function voiceCallArchiveMarkdown(
  call: VoiceCallDto,
  entries: readonly VoiceCallEntryDto[],
  timeZone: string
): string {
  const started = partsOf(call.startedAt, timeZone).full || call.startedAt;
  const lines = [
    `# Voice call · ${started}`,
    "",
    `- Call ID: \`${call.id}\``,
    `- Protocol: \`${call.protocol}\` (\`${call.model}\`)`,
    `- Duration: ${formatDuration(call.durationMs)}`,
    ""
  ];
  for (const entry of entries) {
    const clock = partsOf(entry.createdAt, timeZone).clock;
    lines.push(entryHeading(entry, clock), "", entry.text, "");
  }
  return lines.join("\n");
}

/** Writes the full call transcript as UTF-8 Markdown into `dir` without overwriting any existing file. */
export function writeVoiceCallArchive(
  dir: string,
  call: VoiceCallDto,
  entries: readonly VoiceCallEntryDto[],
  timeZone: string
): string {
  fs.mkdirSync(dir, { recursive: true });
  const text = voiceCallArchiveMarkdown(call, entries, timeZone);
  const { stamp } = partsOf(call.startedAt, timeZone);
  const safeId = call.id.replace(/[^A-Za-z0-9_-]/g, "");
  for (let n = 1; ; n++) {
    const fileName = n === 1 ? `${stamp}-${safeId}.md` : `${stamp}-${safeId}-${n}.md`;
    const file = path.join(dir, fileName);
    try {
      fs.writeFileSync(file, text, { flag: "wx" });
      return file;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
}
