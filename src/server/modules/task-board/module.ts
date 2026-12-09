import type { MandateModule } from "../module.js";
import { initializeTaskBoardSchema } from "./schema.js";
import { mountTaskBoardRoutes } from "./task-board-routes.js";

/** The owner's task board: the owner's routes. The personal agent writes
 *  through its tool, never through these. */
export const taskBoardModule: MandateModule = {
  id: "task-board",
  schema: [initializeTaskBoardSchema],
  mountRoutes: (app, { deps }) => {
    if (deps.taskBoard) mountTaskBoardRoutes(app, deps.taskBoard);
  }
};
