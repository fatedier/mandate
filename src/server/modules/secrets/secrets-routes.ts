import type { Context, Hono } from "hono";
import { API_ROUTES } from "../../../shared/api-contracts.js";
import type { SecretAnswerResponse, SecretRequestsResponse, SecretsDto } from "../../../shared/secrets.js";
import { readJsonObject } from "../../platform/http/json-body.js";
import type { SecretRequests } from "./secret-requests.js";
import { SecretRefusal, type SecretStore } from "./secret-store.js";

/** A refusal is the caller's to read; anything else is ours. */
async function answer(c: Context, run: () => Response | Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof SecretRefusal) return c.json({ error: err.message }, err.status);
    throw err;
  }
}

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

export interface SecretsRoutesDeps {
  store: SecretStore;
  requests: SecretRequests;
}

export function mountSecretsRoutes(app: Hono, secrets: SecretsRoutesDeps): void {
  app.get(API_ROUTES.secrets, (c) => c.json(secrets.store.list() satisfies SecretsDto));
  app.put(API_ROUTES.secret, (c) => answer(c, async () => {
    const body = await readJsonObject(c);
    const value = str(body.value);
    const purpose = str(body.for);
    secrets.store.put(c.req.param("name"), { ...(value !== undefined ? { value } : {}), ...(purpose !== undefined ? { for: purpose } : {}) }, { create: body.create === true });
    return c.json(secrets.store.list() satisfies SecretsDto);
  }));
  app.delete(API_ROUTES.secret, (c) => answer(c, () => {
    secrets.store.remove(c.req.param("name"));
    return c.json(secrets.store.list() satisfies SecretsDto);
  }));
  app.get(API_ROUTES.secretRequests, (c) => {
    const threadId = c.req.query("threadId");
    if (!threadId) return c.json({ error: "Name the conversation: threadId." }, 400);
    return c.json({ requests: secrets.requests.open(threadId) } satisfies SecretRequestsResponse);
  });
  app.post(API_ROUTES.secretRequest, (c) => answer(c, async () => {
    const body = await readJsonObject(c);
    const value = str(body.value);
    if (value === undefined && body.decline !== true) return c.json({ error: "Give a value, or decline." }, 400);
    const outcome = secrets.requests.answer(c.req.param("requestId"), value !== undefined ? { value } : { decline: true });
    return c.json({ outcome } satisfies SecretAnswerResponse);
  }));
}
