import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { editFileTool } from "../src/server/modules/agent/tools/edit-file.js";
import { readFileTool } from "../src/server/modules/agent/tools/read-file.js";
import { nodeTextFileSystem } from "../src/server/platform/fs/text-file-system.js";
import { tempDir } from "./helpers/temp.js";
import { workerToolContext } from "./helpers/typed.js";

const ctx = (wd: string) => workerToolContext(wd, { threadId: "t", wakeId: "w" });

test("editFileTool: rejects when oldString matches multiple times", async () => {
  const wd = tempDir("ef-");
  const f = path.join(wd, "x.txt");
  fs.writeFileSync(f, "a a a");
  const context = ctx(wd);
  await readFileTool.handler({ path: f }, context);
  await expect(editFileTool.handler({ path: f, oldString: "a", newString: "b" }, context))
    .rejects.toThrow(/not unique \(found 3 occurrences\)/i);
});

test("editFileTool: edits[] reports all failing edits and overlaps without modifying the file", async () => {
  const wd = tempDir("ef-");
  const f = path.join(wd, "atomic.txt");
  const original = "foo bar baz\ndup\ndup\n";
  fs.writeFileSync(f, original);
  const context = ctx(wd);
  await readFileTool.handler({ path: f }, context);

  let caught: Error | null = null;
  try {
    await editFileTool.handler(
      {
        path: f,
        edits: [
          { oldString: "foo bar baz", newString: "FOO" },
          { oldString: "foo", newString: "X" },
          { oldString: "baz", newString: "Y" },
          { oldString: "missing", newString: "Z" },
          { oldString: "dup", newString: "DUP" }
        ]
      },
      context
    );
  } catch (err) {
    caught = err as Error;
  }
  expect(caught).not.toBeNull();
  expect(caught!.message).toContain("No edits were applied:");
  expect(caught!.message).toContain("edits[0] and edits[1] overlap");
  expect(caught!.message).toContain("edits[0] and edits[2] overlap");
  expect(caught!.message).toContain("edits[3]: oldString not found");
  expect(caught!.message).toContain("edits[4]: oldString is not unique (found 2 occurrences)");
  expect(fs.readFileSync(f, "utf8")).toBe(original);
});

test("editFileTool: preserves existing file permissions and inode on edit", async () => {
  if (process.platform === "win32") return;
  const wd = tempDir("ef-");
  const context = ctx(wd);

  for (const mode of [0o755, 0o600] as const) {
    const f = path.join(wd, `script-${mode.toString(8)}.sh`);
    fs.writeFileSync(f, "#!/bin/sh\necho a\n", { mode });
    fs.chmodSync(f, mode);
    const beforeIno = fs.statSync(f).ino;

    await readFileTool.handler({ path: f }, context);
    await editFileTool.handler({ path: f, oldString: "echo a", newString: "echo b" }, context);

    const after = fs.statSync(f);
    expect(fs.readFileSync(f, "utf8")).toBe("#!/bin/sh\necho b\n");
    expect(after.mode & 0o777).toBe(mode);
    expect(after.ino).toBe(beforeIno);
  }
});

test("nodeTextFileSystem.atomicWriteText: preserves existing file permissions across atomic replace", () => {
  if (process.platform === "win32") return;
  const wd = tempDir("ef-");

  for (const mode of [0o755, 0o600] as const) {
    const f = path.join(wd, `atomic-${mode.toString(8)}.txt`);
    fs.writeFileSync(f, "old\n", { mode });
    fs.chmodSync(f, mode);

    nodeTextFileSystem.atomicWriteText(f, "new\n", ".testatomic");
    expect(fs.readFileSync(f, "utf8")).toBe("new\n");
    expect(fs.statSync(f).mode & 0o777).toBe(mode);
  }

  // Creating a brand-new file via atomicWriteText still succeeds.
  const created = path.join(wd, "brand-new.txt");
  nodeTextFileSystem.atomicWriteText(created, "fresh\n", ".testatomic");
  expect(fs.readFileSync(created, "utf8")).toBe("fresh\n");
});

test("editFileTool: accepts null/blank filler fields across single-edit and batch modes", async () => {
  const wd = tempDir("ef-filler-");
  const f = path.join(wd, "filler.txt");
  fs.writeFileSync(f, "alpha beta gamma\n");
  const context = ctx(wd);
  await readFileTool.handler({ path: f, offset: null, limit: null }, context);

  // Single-edit mode tolerates edits: [] and replaceAll: null.
  const singleArgs = editFileTool.parameters.parse({
    path: f,
    oldString: "alpha",
    newString: "ALPHA",
    replaceAll: null,
    edits: []
  });
  await editFileTool.handler(singleArgs, context);
  expect(fs.readFileSync(f, "utf8")).toBe("ALPHA beta gamma\n");

  // Batch mode ignores blank/null/false filler values on unused single-edit fields.
  const batchArgs = editFileTool.parameters.parse({
    path: f,
    oldString: "",
    newString: "",
    replaceAll: false,
    edits: [{ oldString: "beta", newString: "BETA", replaceAll: null }]
  });
  await editFileTool.handler(batchArgs, context);
  expect(fs.readFileSync(f, "utf8")).toBe("ALPHA BETA gamma\n");

  // Empty edits[] with no single-edit fields still fails clearly.
  await expect(editFileTool.handler({ path: f, edits: [] }, context))
    .rejects.toThrow("edits must contain at least one edit");
});
