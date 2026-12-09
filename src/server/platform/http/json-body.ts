import type { Context } from "hono";

/** What readJsonBody answers for a body that is not JSON (or is missing). */
export const INVALID_JSON = Symbol("invalid-json");

/** The request's body as JSON, or INVALID_JSON. Each route says what that
 *  means for it: most answer 400, a few treat it as an empty body. */
export async function readJsonBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return INVALID_JSON;
  }
}

/** The request's body as JSON, or `null` when missing or not valid JSON. */
export async function readJsonOrNull(c: Context): Promise<unknown> {
  const parsed = await readJsonBody(c);
  return parsed === INVALID_JSON ? null : parsed;
}

/** The request's body as a plain JSON object, or `{}` when missing, invalid, or
 *  not a JSON object. */
export async function readJsonObject(c: Context): Promise<Record<string, unknown>> {
  const parsed = await readJsonBody(c);
  return parsed !== INVALID_JSON && parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : {};
}
