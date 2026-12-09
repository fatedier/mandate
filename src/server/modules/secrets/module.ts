import type { MandateModule } from "../module.js";
import { initializeSecretsSchema } from "./schema.js";
import { mountSecretsRoutes } from "./secrets-routes.js";

/** The user's routes for their secrets: listed without values, written,
 *  deleted, and the answer on an agent's request card. Agents go through
 *  their `secrets` tool, never through these. */
export const secretsModule: MandateModule = {
  id: "secrets",
  schema: [initializeSecretsSchema],
  mountRoutes: (app, { deps }) => {
    if (deps.secrets) mountSecretsRoutes(app, deps.secrets);
  }
};
