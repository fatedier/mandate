import { expect, test } from "bun:test";
import { isBareAck } from "@/routes/window/chat/tool-details/shape";

test("only a lone ok: true is a bare acknowledgement", () => {
  expect(isBareAck({ ok: true })).toBe(true);
  expect(isBareAck({ ok: true, id: "x" })).toBe(false);
  expect(isBareAck({ ok: false })).toBe(false);
  expect(isBareAck("ok")).toBe(false);
});
