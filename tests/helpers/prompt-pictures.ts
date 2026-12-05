/** The pictures a model was sent in a call's prompt, wherever they sit (a
 *  user message, a tool result), with their bytes: what a test reads the
 *  size of. */
export function picturesIn(prompt: unknown): Array<{ mediaType: string; bytes: Buffer }> {
  const found: Array<{ mediaType: string; bytes: Buffer }> = [];
  const walk = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    const record = value as Record<string, unknown>;
    if (typeof record.mediaType === "string" && record.mediaType.startsWith("image/") && record.data !== undefined) {
      const data = record.data as unknown;
      if (typeof data === "string") found.push({ mediaType: record.mediaType, bytes: Buffer.from(data, "base64") });
      else if (data instanceof Uint8Array) found.push({ mediaType: record.mediaType, bytes: Buffer.from(data) });
      else if (data && typeof data === "object" && typeof (data as { data?: unknown }).data === "string") {
        found.push({ mediaType: record.mediaType, bytes: Buffer.from((data as { data: string }).data, "base64") });
      }
      return;
    }
    for (const child of Object.values(record)) walk(child);
  };
  walk(prompt);
  return found;
}
