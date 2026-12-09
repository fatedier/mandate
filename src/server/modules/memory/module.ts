import type { MandateModule } from "../module.js";
import { WorkerRecordStore } from "../plans/record-store.js";
import { mountMemoryRoutes } from "./memory-routes.js";
import { initializeMemorySchema } from "./schema.js";
import { buildMemoryToolPacks } from "./tool-packs.js";

export const memoryModule: MandateModule = {
  id: "memory",
  schema: [initializeMemorySchema],
  mountRoutes: (app, { deps }) => mountMemoryRoutes(app, deps),
  commonToolPacks: (ctx) => buildMemoryToolPacks({
    scope: ctx.scope,
    memory: ctx.memory,
    agentStore: ctx.agentStore,
    projectsStore: ctx.projectsStore,
    records: ctx.workerRecordStore ?? (ctx.store ? new WorkerRecordStore(ctx.store.db) : null)
  })
};
