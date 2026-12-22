import { expect, test } from "bun:test";
import { pageStyleCss } from "@/routes/personal/page/page-style";

function reader(values: Record<string, string>) {
  return (name: string) => values[name] ?? "";
}

test("the page's stylesheet carries the app's tokens as --mandate-* variables and styles the body with them", () => {
  const css = pageStyleCss(reader({
    "color-scheme": "dark",
    "--background": " #141416",
    "--foreground": "#ededf0",
    "--primary-soft": "#8690fa",
    "--font-sans": "-apple-system, \"SF Pro Text\", sans-serif",
    "--text-sm": "0.875rem"
  }));
  expect(css).toBe(
    ":root{color-scheme:dark;--mandate-bg:#141416;--mandate-fg:#ededf0;--mandate-link:#8690fa;--mandate-font:-apple-system, \"SF Pro Text\", sans-serif;--mandate-size-body:0.875rem}" +
    "body{background:var(--mandate-bg);color:var(--mandate-fg);font-family:var(--mandate-font);font-size:var(--mandate-size-body);line-height:1.5}"
  );
});
