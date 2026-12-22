import { expect, test } from "bun:test";
import { declaredDesktopWidth } from "@/routes/canvas/canvas-desktop-width";

const meta = (content: string) => `<meta name="viewport" content="${content}">`;

test("a page that reflows declares no desktop width", () => {
  expect(declaredDesktopWidth("<title>x</title><p>hi</p>")).toBeNull();
  expect(declaredDesktopWidth(meta("width=device-width, initial-scale=1"))).toBeNull();
  expect(declaredDesktopWidth(meta("width=320"))).toBeNull();
  expect(declaredDesktopWidth(meta("width=1280px"))).toBeNull();
});
