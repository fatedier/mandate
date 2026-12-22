import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The Tauri window paints this colour before the webview does. It must be
// `--sidebar` so the first frame is the sidebar's colour, not white.
const root = join(import.meta.dir, "..", "..");
const rs = readFileSync(join(root, "src-tauri", "src", "lib.rs"), "utf8");
test("the overlay title bar and drag permission are wired", () => {
  expect(rs).toContain("title_bar_style(tauri::TitleBarStyle::Overlay)");
  expect(rs).toContain("traffic_light_position(tauri::LogicalPosition::new(14.0, 20.0))");
  const cap = JSON.parse(readFileSync(join(root, "src-tauri", "capabilities", "default.json"), "utf8")) as { permissions: string[] };
  expect(cap.permissions).toContain("core:window:allow-start-dragging");
});

test("the Dock badge permission is granted", () => {
  const cap = JSON.parse(readFileSync(join(root, "src-tauri", "capabilities", "default.json"), "utf8")) as { permissions: string[] };
  expect(cap.permissions).toContain("core:window:allow-set-badge-count");
});
