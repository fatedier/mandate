import type { Context, Hono } from "hono";
import { API_ROUTES } from "../../../shared/api-contracts.js";
import type { SideChatDto, SideChatsDto } from "../../../shared/api/side-chat.js";
import { readJsonObject } from "../../platform/http/json-body.js";
import { extendRequestTimeout } from "../../platform/http/request-timeout.js";
import type { SideChatResult, SideChatService } from "./side-chat-service.js";

const answer = <T extends object>(c: Context, result: SideChatResult<T>, status: 200 | 201 = 200) =>
  "error" in result && "status" in result ? c.json({ error: result.error }, result.status) : c.json(result, status);

/** Longer than an end waits for a compaction (SideChatService), and than a
 *  summary's call: Bun's idle timeout (10 s) would cut the request first. */
const LONG_REQUEST_SECONDS = 180;

export type SideChatRoutesService = Pick<
  SideChatService,
  "open" | "list" | "rename" | "markSeen" | "summary" | "send" | "discard"
>;

export function mountSideChatRoutes(app: Hono, chats: SideChatRoutesService): void {
  app.post(API_ROUTES.sideChats, (c) => c.json({ sideChat: chats.open() satisfies SideChatDto }, 201));
  app.get(API_ROUTES.sideChats, (c) => c.json({ sideChats: chats.list() } satisfies SideChatsDto));
  app.patch(API_ROUTES.sideChat, async (c) => {
    const renamed = chats.rename(c.req.param("id"), (await readJsonObject(c)).title);
    return answer(c, "error" in renamed ? renamed : { sideChat: renamed });
  });
  app.post(API_ROUTES.sideChatSeen, async (c) => {
    const seen = chats.markSeen(c.req.param("id"), (await readJsonObject(c)).seq);
    return answer(c, "error" in seen ? seen : { sideChat: seen });
  });
  app.post(API_ROUTES.sideChatSummary, async (c) => {
    extendRequestTimeout(c, LONG_REQUEST_SECONDS);
    return answer(c, await chats.summary(c.req.param("id"), c.req.raw.signal));
  });
  app.post(API_ROUTES.sideChatSend, async (c) => {
    extendRequestTimeout(c, LONG_REQUEST_SECONDS);
    const input = await readJsonObject(c);
    return answer(c, await chats.send(c.req.param("id"), { summary: input.summary, note: input.note }));
  });
  app.delete(API_ROUTES.sideChat, async (c) => {
    extendRequestTimeout(c, LONG_REQUEST_SECONDS);
    return answer(c, await chats.discard(c.req.param("id")));
  });
}
