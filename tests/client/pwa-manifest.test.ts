import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const html = readFileSync(join(root, "src", "client", "index.html"), "utf8");
test("the page links the manifest, an Apple touch icon and a theme colour per scheme", () => {
  // With credentials: behind HTTP auth the fetch otherwise gets a 401
  // (e2e/pwa-manifest-auth tests it in a browser).
  expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials" />');
  expect(html).toContain('<link rel="apple-touch-icon" href="/pwa/apple-touch-icon.png" />');
  expect(html).toContain('<meta name="theme-color" content="#f1efe9" media="(prefers-color-scheme: light)" />');
  expect(html).toContain('<meta name="theme-color" content="#18181b" media="(prefers-color-scheme: dark)" />');
  expect(html).toContain('<meta name="mobile-web-app-capable" content="yes" />');
});
