import { z } from "zod";
import { SECRET_FOR_MAX_CHARS, SECRET_NAME_ERROR, SECRET_WHY_MAX_CHARS, isSecretName } from "../../../shared/secrets.js";

const nameParam = z.string().trim()
  .describe("The secret's name, which is its file name: letters, digits, `-`, `_` and `.`, such as `staging-api-admin-key`.");
const forParam = z.string().trim().max(SECRET_FOR_MAX_CHARS)
  .describe("What the secret is, in one line the user will read, such as \"Staging API admin key\".");
const whyParam = z.string().trim().max(SECRET_WHY_MAX_CHARS)
  .describe("Why you need it now, in a sentence or two the user will read, in their language.");
const requestIdParam = z.string().trim()
  .describe("For withdraw: the secret request id (`sreq_…`) to take back. Optional when `name` is given.");
const threadIdParam = z.string().trim()
  .describe("For withdraw: another open thread's id whose secret request should be withdrawn. Omit for this conversation.");

function validateSecretsInput(
  input: {
    action: "list" | "ask" | "withdraw";
    name?: string | null;
    for?: string | null;
    why?: string | null;
    requestId?: string | null;
    threadId?: string | null;
  },
  ctx: z.RefinementCtx
): void {
  if (input.action === "ask") {
    if (!input.name) ctx.addIssue({ code: "custom", path: ["name"], message: "`ask` needs the secret's `name`" });
    else if (!isSecretName(input.name)) ctx.addIssue({ code: "custom", path: ["name"], message: SECRET_NAME_ERROR });
    if (!input.for) ctx.addIssue({ code: "custom", path: ["for"], message: "`ask` needs what the secret is `for`" });
    if (!input.why) ctx.addIssue({ code: "custom", path: ["why"], message: "`ask` needs `why` you need it now" });
    if (input.requestId) ctx.addIssue({ code: "custom", path: ["requestId"], message: "`requestId` is only for `withdraw`" });
    if (input.threadId) ctx.addIssue({ code: "custom", path: ["threadId"], message: "`threadId` is only for `withdraw`" });
    return;
  }
  if (input.action === "withdraw") {
    if (!input.name && !input.requestId) {
      ctx.addIssue({ code: "custom", path: ["name"], message: "`withdraw` needs `name` or `requestId`" });
    }
    if (input.name && !isSecretName(input.name)) {
      ctx.addIssue({ code: "custom", path: ["name"], message: SECRET_NAME_ERROR });
    }
  }
}

export const secretsAskParams = z.object({
  action: z.enum(["list", "ask", "withdraw"]),
  name: nameParam.nullable().optional(),
  for: forParam.nullable().optional(),
  why: whyParam.nullable().optional(),
  requestId: requestIdParam.nullable().optional()
}).strict().superRefine(validateSecretsInput);

export const secretsPersonalParams = z.object({
  action: z.enum(["list", "ask", "withdraw"]),
  name: nameParam.nullable().optional(),
  for: forParam.nullable().optional(),
  why: whyParam.nullable().optional(),
  requestId: requestIdParam.nullable().optional(),
  threadId: threadIdParam.nullable().optional()
}).strict().superRefine(validateSecretsInput);

export const secretsListParams = z.object({ action: z.enum(["list"]) }).strict();
