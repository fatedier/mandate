import { expect, test } from "bun:test";
import {
  mentionsMetadata, mentionsOf, type Mention
} from "../src/shared/mentions.js";

const thread = (id: string, label: string): Mention => ({ kind: "thread", id, label });
const A = thread("thr_a", "Parser errors");

test("mentionsOf reads what mentionsMetadata wrote and drops malformed entries", () => {
  expect(mentionsOf({ type: "text", text: "@Parser errors", metadata: mentionsMetadata([A]) })).toEqual([A]);
  expect(mentionsOf({ type: "text", text: "x", metadata: { mentions: [{ kind: "thread" }, { kind: "thread", id: "thr_x" }, 3, A] } })).toEqual([A]);
  expect(mentionsOf({ type: "assistant", text: "x" } as never)).toStrictEqual([]);
  expect(mentionsOf({ type: "text", text: "x" })).toStrictEqual([]);
});
