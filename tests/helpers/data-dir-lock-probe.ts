// Run as its own process to verify cross-process data-dir lock enforcement.
import { isDataDirLockedByAnotherProcess, lockDataDir } from "../../src/server/platform/fs/data-dir-lock.js";
import { MandateStore } from "../../src/server/app/store.js";
import { createAppContainer } from "../../src/server/app/container.js";

const dir = process.argv[2]!;
const mode = process.argv[3] ?? "lock";

if (mode === "lock") {
  const lock = await lockDataDir(dir, { waitMs: 0 });
  console.log(lock ? "GOT" : "REFUSED");
} else if (mode === "probe-other") {
  console.log(isDataDirLockedByAnotherProcess(dir) ? "LOCKED" : "FREE");
} else if (mode === "open-store") {
  try {
    const store = new MandateStore(dir);
    store.db.close();
    console.log("OPENED");
  } catch (error) {
    console.log(`REFUSED:${error instanceof Error ? error.message : String(error)}`);
  }
} else if (mode === "open-container") {
  process.env.MANDATE_DATA_DIR = dir;
  try {
    const container = await createAppContainer();
    await container.dispose();
    console.log("OPENED");
  } catch (error) {
    console.log(`REFUSED:${error instanceof Error ? error.message : String(error)}`);
  }
}
