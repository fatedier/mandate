import * as path from "node:path";

const readFilesByThread = new Map<string, Set<string>>();

export function markFileRead(threadId: string, filePath: string): void {
  const key = path.resolve(filePath);
  let files = readFilesByThread.get(threadId);
  if (!files) {
    files = new Set();
    readFilesByThread.set(threadId, files);
  }
  files.add(key);
}

export function hasThreadReadFile(threadId: string, filePath: string): boolean {
  return readFilesByThread.get(threadId)?.has(path.resolve(filePath)) ?? false;
}
