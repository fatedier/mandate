import type { AgentMessageContent } from "./agent-message-types.js";
import type { AgentMessageDto } from "./api/agents.js";
import { CALL_TOOL_NAME } from "./deferred-tools.js";

/** Secrets the user keeps for agents: one file per secret, holding only its
 *  value, under the data directory's `private/secrets/`. Agents read a file
 *  inside the command that needs it. A value given on a request's card or in
 *  Settings never passes through a conversation; one an agent prints does.
 *
 *  A request is its `secrets` `ask` result, as a question is its `questions` `ask`
 *  result: open from that row until the `secret` row that settles it, or a
 *  later ask for the same name in the same conversation. Pure, so the page and
 *  the server read requests by one rule. */

export const SECRETS_TOOL = "secrets";
export const SECRETS_DIR = "private/secrets";
export const SECRET_NAME_MAX_CHARS = 100;
export const SECRET_FOR_MAX_CHARS = 200;
export const SECRET_WHY_MAX_CHARS = 1000;
export const SECRET_VALUE_MAX_BYTES = 64 * 1024;

/** A name is a file name: letters, digits, `-`, `_` and `.`, never leading
 *  with `.` (no hidden file, no `.` or `..`). */
const NAME_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

export const SECRET_NAME_ERROR = "Use only letters, digits, -, _ and .";

export function isSecretName(name: string): boolean {
  return name.length > 0 && name.length <= SECRET_NAME_MAX_CHARS && NAME_PATTERN.test(name);
}

/** A value as it is kept: without the blank space around it, and a
 *  multi-line one (a PEM key) ending in its own line break. */
export function normalizeSecretValue(raw: string): string {
  const value = raw.trim();
  return value.includes("\n") ? `${value}\n` : value;
}

export interface SecretDto {
  name: string;
  for: string;
  path: string;
  updatedAt: string;
}

export interface SecretsDto {
  /** Where the files are, as agents read them. */
  dir: string;
  secrets: SecretDto[];
}

export type SecretOutcome = "saved" | "replaced" | "declined";
export type SecretSettledOutcome = SecretOutcome | "withdrawn";
export type SecretRequestState = "open" | SecretSettledOutcome;

/** A request as its ask row carries it. */
export interface SecretRequestDto {
  requestId: string;
  name: string;
  for: string;
  why: string;
  /** A secret of this name was kept when it was asked: a value replaces it. */
  replaces: boolean;
  /** When the kept one last changed, if it replaces one. */
  replacesUpdatedAt: string | null;
  askedAt: string;
  /** Where it is saved, as agents' commands name it. */
  dir: string;
}

/** Where secrets are kept in the standalone app's data directory: what a
 *  request carries no word of is read as there. */
export const DEFAULT_SECRETS_SHOWN_DIR = `~/.mandate/${SECRETS_DIR}`;

/** A conversation's open requests, as the page asks for them. */
export interface SecretRequestsResponse {
  requests: SecretRequestDto[];
}

/** What an answer to a request returns to the page. */
export interface SecretAnswerResponse {
  outcome: SecretOutcome;
}

const SETTLED_KEY = "secretRequest";

/** The mark on the row that settles a request, for the page; the model reads its text. */
export function secretSettledMetadata(requestId: string, name: string, outcome: SecretSettledOutcome): Record<string, unknown> {
  return { [SETTLED_KEY]: { requestId, name, outcome } };
}

type Row = Pick<AgentMessageDto, "role" | "source" | "content" | "createdAt">;

function isSecretsToolName(toolName: string): boolean {
  return toolName === SECRETS_TOOL || toolName === CALL_TOOL_NAME;
}

/** The request a row asked, or null: only an ask the tool accepted. */
export function secretAskedOf(content: AgentMessageContent, createdAt: string): SecretRequestDto | null {
  if (content.type !== "tool_result" || !isSecretsToolName(content.toolName) || content.isError) return null;
  const result = content.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const r = result as Record<string, unknown>;
  if (r.asked !== true || typeof r.requestId !== "string" || typeof r.name !== "string") return null;
  return {
    requestId: r.requestId,
    name: r.name,
    for: typeof r.for === "string" ? r.for : "",
    why: typeof r.why === "string" ? r.why : "",
    replaces: r.replaces === true,
    replacesUpdatedAt: typeof r.replacesUpdatedAt === "string" ? r.replacesUpdatedAt : null,
    askedAt: createdAt,
    dir: typeof r.dir === "string" && r.dir ? r.dir : DEFAULT_SECRETS_SHOWN_DIR
  };
}

/** The request a `secrets` `withdraw` tool result took back, or null. */
export function secretWithdrawnOf(content: AgentMessageContent): { requestId: string; name: string; threadId?: string } | null {
  if (content.type !== "tool_result" || !isSecretsToolName(content.toolName) || content.isError) return null;
  const result = content.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const r = result as Record<string, unknown>;
  if (r.withdrawn !== true || typeof r.requestId !== "string" || typeof r.name !== "string") return null;
  return {
    requestId: r.requestId,
    name: r.name,
    ...(typeof r.threadId === "string" && r.threadId ? { threadId: r.threadId } : {})
  };
}

/** The request a row settles and how, or null for any other row. */
export function secretSettledOf(row: Pick<Row, "role" | "source" | "content">): { requestId: string; name: string; outcome: SecretSettledOutcome } | null {
  if (row.role !== "user" || row.source !== "secret" || row.content.type !== "text") return null;
  const raw = row.content.metadata?.[SETTLED_KEY];
  if (!raw || typeof raw !== "object") return null;
  const { requestId, name, outcome } = raw as { requestId?: unknown; name?: unknown; outcome?: unknown };
  if (typeof requestId !== "string" || typeof name !== "string") return null;
  if (outcome !== "saved" && outcome !== "replaced" && outcome !== "declined" && outcome !== "withdrawn") return null;
  return { requestId, name, outcome };
}

/** Every request a conversation's rows asked, each with where it stands. */
export function secretRequestStates(rows: readonly Row[]): Array<{ request: SecretRequestDto; state: SecretRequestState }> {
  const all: Array<{ request: SecretRequestDto; state: SecretRequestState }> = [];
  for (const row of rows) {
    if (row.role === "tool") {
      const asked = secretAskedOf(row.content, row.createdAt);
      if (asked) {
        // A later ask for the same name (in any case, as the disk takes names)
        // stands in the place of an open one.
        const name = asked.name.toLowerCase();
        for (const entry of all) if (entry.state === "open" && entry.request.name.toLowerCase() === name) entry.state = "withdrawn";
        all.push({ request: asked, state: "open" });
        continue;
      }
      const withdrawn = secretWithdrawnOf(row.content);
      if (withdrawn) {
        const entry = all.find((e) => e.request.requestId === withdrawn.requestId);
        if (entry && entry.state === "open") entry.state = "withdrawn";
      }
      continue;
    }
    const settled = secretSettledOf(row);
    if (!settled) continue;
    const entry = all.find((e) => e.request.requestId === settled.requestId);
    if (entry && entry.state === "open") entry.state = settled.outcome;
  }
  return all;
}

/** The requests still waiting on the user, oldest first. */
export function openSecretRequests(rows: readonly Row[]): SecretRequestDto[] {
  return secretRequestStates(rows).filter((e) => e.state === "open").map((e) => e.request);
}

/** A request's line where the user's attention is gathered. */
export function secretAskLine(name: string): string {
  return `Asks for secret ${name}`;
}
