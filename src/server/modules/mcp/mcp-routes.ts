import type { Context, Hono } from "hono";
import { API_ROUTES } from "../../../shared/api-contracts.js";
import {
  type McpServerPatchInput,
  type McpServerWriteInput,
  type McpServersResponseDto
} from "../../../shared/mcp.js";
import { readJsonObject } from "../../platform/http/json-body.js";
import { createMcpSchema, formatMcpValidationError, patchMcpSchema } from "./mcp-schemas.js";
import { McpRefusal } from "./mcp-store.js";
import type { McpService } from "./mcp-service.js";

async function answer(c: Context, run: () => Response | Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof McpRefusal) return c.json({ error: err.message }, err.status);
    throw err;
  }
}

export function mountMcpRoutes(app: Hono, mcp: McpService): void {
  app.get(API_ROUTES.settingsMcp, (c) =>
    c.json({ servers: mcp.list() } satisfies McpServersResponseDto)
  );

  app.post(API_ROUTES.settingsMcp, (c) =>
    answer(c, async () => {
      const body = await readJsonObject(c);
      if (body.importJson !== undefined) {
        if (typeof body.importJson !== "string") {
          return c.json({ error: "`importJson` must be a JSON string." }, 400);
        }
        const result = mcp.importJson(body.importJson);
        return c.json(result, 201);
      }
      const parsed = createMcpSchema.safeParse(body);
      if (!parsed.success) {
        return c.json({ error: formatMcpValidationError(parsed.error) }, 400);
      }
      const server = mcp.create(parsed.data as McpServerWriteInput);
      return c.json({ server, servers: mcp.list() }, 201);
    })
  );

  app.patch(API_ROUTES.settingsMcpServer, (c) =>
    answer(c, async () => {
      const id = c.req.param("id");
      const body = await readJsonObject(c);
      const parsed = patchMcpSchema.safeParse(body);
      if (!parsed.success) {
        return c.json({ error: formatMcpValidationError(parsed.error) }, 400);
      }
      const server = await mcp.update(id, parsed.data as McpServerPatchInput);
      return c.json({ server, servers: mcp.list() });
    })
  );

  app.delete(API_ROUTES.settingsMcpServer, (c) =>
    answer(c, async () => {
      const id = c.req.param("id");
      await mcp.remove(id);
      return c.json({ servers: mcp.list() } satisfies McpServersResponseDto);
    })
  );

  app.get(API_ROUTES.settingsMcpOAuthStatus, (c) => {
    c.header("Cache-Control", "no-store");
    const requestId = c.req.query("requestId")?.trim() ?? "";
    if (!requestId) return c.json({ error: "requestId is required." }, 400);
    const status = mcp.getOAuthLoginStatus(requestId);
    if (!status) return c.json({ error: "OAuth sign-in session not found." }, 404);
    return c.json(status);
  });

  app.post(API_ROUTES.settingsMcpOAuthComplete, (c) =>
    answer(c, async () => {
      c.header("Cache-Control", "no-store");
      const body = await readJsonObject(c);
      const requestId = typeof body.requestId === "string" ? body.requestId.trim() : "";
      const callbackUrl = typeof body.callbackUrl === "string" ? body.callbackUrl.trim() : "";
      if (!requestId) return c.json({ error: "requestId is required." }, 400);
      if (!callbackUrl) return c.json({ error: "callbackUrl is required." }, 400);
      const status = await mcp.completeOAuthLogin(requestId, callbackUrl);
      return c.json(status);
    })
  );

  app.post(API_ROUTES.settingsMcpOAuthCancel, (c) =>
    answer(c, async () => {
      c.header("Cache-Control", "no-store");
      const body = await readJsonObject(c);
      const requestId = typeof body.requestId === "string" ? body.requestId.trim() : "";
      if (!requestId) return c.json({ error: "requestId is required." }, 400);
      return c.json(mcp.cancelOAuthLogin(requestId));
    })
  );

  app.post(API_ROUTES.settingsMcpOAuthStart, (c) =>
    answer(c, async () => {
      c.header("Cache-Control", "no-store");
      const id = c.req.param("id");
      const body = await readJsonObject(c);
      const openBrowser = typeof body.openBrowser === "boolean" ? body.openBrowser : true;
      const result = await mcp.startOAuthLogin(id, { openBrowser });
      return c.json(result);
    })
  );

  app.post(API_ROUTES.settingsMcpOAuthLogout, (c) =>
    answer(c, async () => {
      c.header("Cache-Control", "no-store");
      const id = c.req.param("id");
      const server = await mcp.logoutOAuth(id);
      return c.json({ server, servers: mcp.list() });
    })
  );

  app.post(API_ROUTES.settingsMcpTest, (c) =>
    answer(c, async () => {
      const id = c.req.param("id");
      const result = await mcp.test(id, { signal: c.req.raw.signal });
      return c.json(result);
    })
  );
}
