import type { Context } from "hono";
import { getBunServer } from "hono/bun";

/**
 * Raises (or disables with `0`) Bun's per-request idle timeout (default 10 s).
 * In-process `app.request()` calls have no Bun server and safely no-op.
 */
export function extendRequestTimeout(c: Context, seconds: number): void {
  const server = c.env
    ? getBunServer<{ timeout?: (request: Request, seconds: number) => void }>(c)
    : undefined;
  server?.timeout?.(c.req.raw, seconds);
}
