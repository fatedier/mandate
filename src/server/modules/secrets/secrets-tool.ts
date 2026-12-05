import { z } from "zod";
import { SECRETS_TOOL, type SecretDto } from "../../../shared/secrets.js";
import type { ToolDefinition } from "../agent/tool-registry.js";
import { shownDir, type SecretStore } from "./secret-store.js";
import type { SecretAskResult, SecretRequests, SecretWithdrawResult } from "./secret-requests.js";
import { secretsAskParams, secretsListParams, secretsPersonalParams } from "./secrets-tool-schema.js";

const intro = (dir: string) => `Secrets the user keeps for agents: API keys, tokens, passwords. Each is a file at \`${dir}/<name>\` that holds only the value; your commands can read it.`;
const LIST = "- `list`: each secret's name, what it is for, its path, and when it last changed. Never the values.";
const ASK = "- `ask`: ask the user for a secret through a card in this conversation; they type the value into the card, not into the chat. Give its `name`, what it is `for`, and `why` you need it now. Asking for a name that exists replaces its value. The call returns at once; when the user saves or declines, you hear of it in a message, with the path and never the value.";
const WITHDRAW = "- `withdraw`: take back an open secret request you asked in this conversation when it is no longer needed. Give `name` or `requestId`.";
const WITHDRAW_PERSONAL = "- `withdraw`: take back an open secret request when it is no longer needed. Give `name` or `requestId`; pass `threadId` (or that thread's `requestId`) to withdraw an open request from another thread without waking it.";
const ASK_MANAGER = "When a secret you need is not listed, tell your manager its name and what it is for; never ask for the value itself.";
const ASK_IN_REPORT = "When a secret you need is not listed, name it and what it is for in your report; never ask for the value itself.";
// The assignment is a statement of its own: before a command, the shell
// expands `$TOKEN` in its words before the assignment takes.
const howToRead = (dir: string) => `Read a secret inside the command that needs it, from its file, each time: \`TOKEN="$(cat ${dir}/<name>)"; curl -H "Authorization: Bearer $TOKEN" …\`. Never write a value out: not in a reply, a file, a log, or a command line. What a command prints enters the conversation as it is, a value included.`;

/** The description for a manager: lists, asks, and withdraws in its own
 *  conversation, naming where this server keeps the secrets. */
export const secretsDescription = (dir: string) => [intro(dir), "", LIST, ASK, WITHDRAW, "", howToRead(dir)].join("\n");
/** The description for the personal agent: lists, asks, and withdraws in its
 *  own conversation or another open thread. */
export const secretsPersonalDescription = (dir: string) => [intro(dir), "", LIST, ASK, WITHDRAW_PERSONAL, "", howToRead(dir)].join("\n");
/** The description for a worker: it lists, and its manager asks. */
export const secretsWorkerDescription = (dir: string) => [intro(dir), "", LIST, ASK_MANAGER, "", howToRead(dir)].join("\n");
/** The description for a duty thread: it lists, and names missing ones in its report. */
export const secretsDutyDescription = (dir: string) => [intro(dir), "", LIST, ASK_IN_REPORT, "", howToRead(dir)].join("\n");

type ListResult = { dir: string; secrets: SecretDto[] };

/** `secrets` for an agent that may ask the user, or (without `requests`) for one that only lists. */
export function buildSecretsTool(deps: {
  store: SecretStore;
  requests?: SecretRequests;
  mode?: "worker" | "duty" | "manager" | "personal";
}): ToolDefinition {
  const list = (): ListResult => deps.store.list();
  const dir = shownDir(deps.store.dir);
  if (!deps.requests) {
    const description = deps.mode === "duty" ? secretsDutyDescription(dir) : secretsWorkerDescription(dir);
    const tool: ToolDefinition<z.infer<typeof secretsListParams>, ListResult> = {
      name: SECRETS_TOOL, description, parameters: secretsListParams, handler: async () => list()
    };
    return tool as ToolDefinition;
  }
  const requests = deps.requests;
  if (deps.mode === "personal") {
    const tool: ToolDefinition<z.infer<typeof secretsPersonalParams>, ListResult | SecretAskResult | SecretWithdrawResult> = {
      name: SECRETS_TOOL,
      description: secretsPersonalDescription(dir),
      parameters: secretsPersonalParams,
      handler: async (input, ctx) => {
        if (input.action === "list") return list();
        if (input.action === "withdraw") {
          return requests.withdraw(ctx.threadId, {
            ...(input.name ? { name: input.name } : {}),
            ...(input.requestId ? { requestId: input.requestId } : {}),
            ...(input.threadId ? { threadId: input.threadId } : {}),
            allowCrossThread: true
          });
        }
        return requests.ask(ctx.threadId, { name: input.name!, for: input.for!, why: input.why! });
      }
    };
    return tool as ToolDefinition;
  }
  const tool: ToolDefinition<z.infer<typeof secretsAskParams>, ListResult | SecretAskResult | SecretWithdrawResult> = {
    name: SECRETS_TOOL,
    description: secretsDescription(dir),
    parameters: secretsAskParams,
    handler: async (input, ctx) => {
      if (input.action === "list") return list();
      if (input.action === "withdraw") {
        return requests.withdraw(ctx.threadId, {
          ...(input.name ? { name: input.name } : {}),
          ...(input.requestId ? { requestId: input.requestId } : {})
        });
      }
      return requests.ask(ctx.threadId, { name: input.name!, for: input.for!, why: input.why! });
    }
  };
  return tool as ToolDefinition;
}
