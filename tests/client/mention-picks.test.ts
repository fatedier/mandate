import { expect, test } from "bun:test";
import { mentionQueryAt } from "@/routes/window/chat/mention-draft";
import { shiftPicks, type MentionPick } from "@/routes/window/chat/mention-picks";

// ── the @ query being typed (mention-draft) ──────────────────────────

test("@ opens at the start, after a space, and after Chinese text, not inside an email", () => {
  expect(mentionQueryAt("ask @parser", 11)).toEqual({ start: 4, query: "parser" });
  expect(mentionQueryAt("跟进@parser", 9)).toEqual({ start: 2, query: "parser" });
  expect(mentionQueryAt("@", 1)).toEqual({ start: 0, query: "" });
  expect(mentionQueryAt("me@x.com", 8)).toBe(null);
});

// ── the picks in the text (mention-picks) ────────────────────────────

const pick = (label: string, start: number, id = `thr_${label}`): MentionPick => ({ mention: { kind: "thread", id, label }, start });
const at = (picks: MentionPick[]) => picks.map((p) => [p.mention.label, p.start]);

test("typing right at a pick's edges keeps it, at its start moving it along", () => {
  const p = [pick("Same", 0)];
  expect(at(shiftPicks(p, "@Same", "x@Same"))).toEqual([["Same", 1]]);
  expect(at(shiftPicks(p, "@Same", "@Same!"))).toEqual([["Same", 0]]);
});
