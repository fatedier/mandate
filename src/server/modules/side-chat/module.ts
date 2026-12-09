import type { MandateModule } from "../module.js";
import { scopePack } from "../../runtime/scope-packs.js";
import { mountSideChatRoutes } from "./side-chat-routes.js";
import { buildSideChatScope } from "./side-chat-scope.js";
import { initializeSideChatSchema } from "./side-chat-sends.js";

/** Side chats: the personal agent's conversation forked into threads of
 *  their own. Their messages go through the thread routes. */
export const sideChatModule: MandateModule = {
  id: "side-chat",
  schema: [initializeSideChatSchema],
  scopePacks: (ctx) => [scopePack("side_chat", () => buildSideChatScope(ctx.sideChat))],
  mountRoutes: (app, { deps }) => {
    if (deps.sideChats) mountSideChatRoutes(app, deps.sideChats);
  }
};
