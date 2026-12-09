import { $ } from "bun";

/**
 * The target triple of this machine's Rust toolchain. Without Rust on PATH the
 * script stops with how to get it, rather than with a shell error's stack.
 */
export async function hostTriple(): Promise<string> {
  if (!Bun.which("rustc")) {
    console.error(
      "[tauri] rustc was not found. The desktop app is built with Rust: install it from https://rustup.rs, then open a new terminal.",
    );
    process.exit(1);
  }
  try {
    return (await $`rustc --print host-tuple`.text()).trim();
  } catch {
    const verbose = await $`rustc -Vv`.text();
    const hostLine = verbose.split("\n").find((line) => line.startsWith("host: "));
    if (!hostLine) throw new Error("Could not determine Rust host triple");
    return hostLine.replace("host: ", "").trim();
  }
}
