import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export interface TextFileSystem {
  exists(filePath: string): boolean;
  readText(filePath: string): string;
  writeText(filePath: string, contents: string): void;
  mkdirp(dirPath: string): void;
  atomicWriteText(filePath: string, contents: string, tmpPrefix?: string): void;
}

export const nodeTextFileSystem: TextFileSystem = {
  exists(filePath) {
    return fs.existsSync(filePath);
  },

  readText(filePath) {
    return fs.readFileSync(filePath, "utf8");
  },

  writeText(filePath, contents) {
    fs.writeFileSync(filePath, contents, "utf8");
  },

  mkdirp(dirPath) {
    fs.mkdirSync(dirPath, { recursive: true });
  },

  atomicWriteText(filePath, contents, tmpPrefix = ".tmp") {
    let existingMode: number | undefined;
    try {
      existingMode = fs.statSync(filePath).mode & 0o777;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
    const tmp = path.join(path.dirname(filePath), `${tmpPrefix}-${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(
        tmp,
        contents,
        existingMode !== undefined ? { encoding: "utf8", mode: existingMode } : "utf8"
      );
      if (existingMode !== undefined) {
        // Apply mode explicitly so process umask cannot strip bits (e.g. +x or g+w).
        fs.chmodSync(tmp, existingMode);
      }
      fs.renameSync(tmp, filePath);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch { /* ignore cleanup failure */ }
      throw error;
    }
  }
};
