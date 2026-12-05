import type { MandateModule } from "../module.js";
import { initializeAcpSchema } from "./schema.js";

export const acpModule: MandateModule = {
  id: "acp",
  schema: [initializeAcpSchema]
};
