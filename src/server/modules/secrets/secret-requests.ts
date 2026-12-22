import type { Database } from "bun:sqlite";
import { newId } from "../../platform/ids.js";
import { SSE_EVENTS } from "../../../shared/api/sse.js";
import {
  SECRET_NAME_ERROR, isSecretName, secretAskLine, secretSettledMetadata,
  type SecretOutcome, type SecretRequestDto
} from "../../../shared/secrets.js";
import type { AgentMessage, AgentStore } from "../agent/agent-store.js";
import type { AgentSseEmitter } from "../sse/sse-events.js";
import { SecretRefusal, shownDir, type SecretStore } from "./secret-store.js";

/** What an ask returns to the agent, and what the page reads its card from. */
export interface SecretAskResult {
  asked: true;
  requestId: string;
  name: string;
  for: string;
  why: string;
  replaces: boolean;
  replacesUpdatedAt: string | null;
  /** Where it is saved, as agents' commands name it. */
  dir: string;
}

/** What a withdrawal returns to the agent, and what its conversation reads to close its own ask. */
export interface SecretWithdrawResult {
  withdrawn: true;
  requestId: string;
  name: string;
  threadId: string;
}

/** The agents' requests for secrets: asked in a conversation, answered by
 *  the user on its card. An answer writes the secret and tells the agent in
 *  a message of its own, by name and path, never the value. */
export class SecretRequests {
  constructor(private readonly deps: {
    db: Database;
    store: SecretStore;
    agentStore: Pick<AgentStore, "enqueueMailboxMessage" | "appendMessage" | "drainPassiveMailboxToMessages" | "getThreadById">;
    /** Wakes a conversation for mail it was sent. */
    wake: (threadId: string) => void;
    /** Emits a passive settlement row when a cross-thread withdrawal lands on a resting thread. */
    sse?: Pick<AgentSseEmitter, "emit">;
    /** True while a thread runs a turn: a cross-thread withdrawal note waits in its mailbox until the next step. */
    isBusy?: (threadId: string) => boolean;
    /** A conversation's requests changed: what waits on the user is read again. */
    onChanged?: (threadId: string) => void;
  }) {}

  ask(threadId: string, input: { name: string; for: string; why: string }): SecretAskResult {
    if (!isSecretName(input.name)) throw new SecretRefusal(SECRET_NAME_ERROR, 400);
    const kept = this.deps.store.get(input.name);
    // Asked by another case of a kept one's name: that one is what is asked for.
    const name = kept?.name ?? input.name;
    const id = newId("sreq");
    const now = new Date().toISOString();
    this.deps.db.transaction(() => {
      // A later ask for the same name stands in the place of an open one.
      this.deps.db.prepare(`update secret_requests set status = 'withdrawn', settled_at = ? where thread_id = ? and lower(name) = lower(?) and status = 'open'`)
        .run(now, threadId, name);
      this.deps.db.prepare(
        `insert into secret_requests (id, thread_id, name, purpose, reason, status, created_at) values (?, ?, ?, ?, ?, 'open', ?)`
      ).run(id, threadId, name, input.for, input.why, now);
    })();
    this.deps.onChanged?.(threadId);
    return { asked: true, requestId: id, name, for: input.for, why: input.why, replaces: kept !== null, replacesUpdatedAt: kept?.updatedAt ?? null, dir: shownDir(this.deps.store.dir) };
  }

  /** The user's answer on a request's card: a value saves it (replacing a kept one), or they decline. */
  answer(requestId: string, answer: { value: string } | { decline: true }): SecretOutcome {
    const row = this.deps.db.prepare(`select thread_id, name, purpose, status from secret_requests where id = ?`).get(requestId) as
      { thread_id: string; name: string; purpose: string; status: string } | null;
    // An archived conversation is read-only, and could not be woken to hear the answer.
    const thread = row ? this.deps.agentStore.getThreadById(row.thread_id) : null;
    if (!row || !thread || thread.archivedAt) throw new SecretRefusal("This request is gone.", 404);
    if (row.status !== "open") throw new SecretRefusal("This request was already answered or taken back.", 409);
    let outcome: SecretOutcome = "declined";
    let savedAs = row.name;
    if ("value" in answer) {
      // Not checked against what the card showed: two open requests for one
      // name, the second answered after the first, replaces the first's value
      // with no warning on its card. Rare, and the user typed both.
      const put = this.deps.store.put(row.name, { value: answer.value, ...(row.purpose ? { for: row.purpose } : {}) });
      outcome = put.replaced ? "replaced" : "saved";
      savedAs = put.name;
    }
    const path = this.deps.store.pathOf(savedAs);
    const text = outcome === "saved"
      ? `[Secret saved] \`${savedAs}\` is at \`${path}\`.`
      : outcome === "replaced"
        ? `[Secret replaced] \`${savedAs}\` at \`${path}\` has a new value.`
        : `[Secret declined] The user declined to give \`${row.name}\`.`;
    this.deps.db.transaction(() => {
      this.deps.db.prepare(`update secret_requests set status = ?, settled_at = ? where id = ?`).run(outcome, new Date().toISOString(), requestId);
      this.deps.agentStore.enqueueMailboxMessage({
        threadId: row.thread_id, role: "user", source: "secret",
        content: { type: "text", text, metadata: secretSettledMetadata(requestId, row.name, outcome) }
      });
    })();
    this.deps.onChanged?.(row.thread_id);
    this.deps.wake(row.thread_id);
    return outcome;
  }

  /** Take back an open secret request: either the caller's own (settled by the
   *  tool result itself so mid-turn tool-call pairing stays intact) or, when
   *  `allowCrossThread` is set (the personal agent), another open thread's
   *  request without waking that thread. */
  withdraw(
    callerThreadId: string,
    input: { name?: string; requestId?: string; threadId?: string; allowCrossThread?: boolean }
  ): SecretWithdrawResult {
    const allowCrossThread = input.allowCrossThread === true;
    const requestId = input.requestId?.trim() || undefined;
    const name = input.name?.trim() || undefined;
    const explicitThreadId = input.threadId?.trim() || undefined;
    if (!allowCrossThread && explicitThreadId && explicitThreadId !== callerThreadId) {
      throw new SecretRefusal("You can only withdraw secret requests from this conversation.", 403);
    }
    if (!requestId && !name) {
      throw new SecretRefusal("Give `name` or `requestId` to withdraw a secret request.", 400);
    }
    if (name && !isSecretName(name)) {
      throw new SecretRefusal(SECRET_NAME_ERROR, 400);
    }

    let row: { id: string; thread_id: string; name: string; status: string } | null;
    if (requestId) {
      row = this.deps.db.prepare(`select id, thread_id, name, status from secret_requests where id = ?`).get(requestId) as
        { id: string; thread_id: string; name: string; status: string } | null;
      if (!row) throw new SecretRefusal("No secret request with that id.", 404);
      if (!allowCrossThread && row.thread_id !== callerThreadId) {
        throw new SecretRefusal("You can only withdraw secret requests from this conversation.", 403);
      }
      if (explicitThreadId && row.thread_id !== explicitThreadId) {
        throw new SecretRefusal("That secret request belongs to a different thread.", 400);
      }
      if (name && row.name.toLowerCase() !== name.toLowerCase()) {
        throw new SecretRefusal("That secret request is for a different secret name.", 400);
      }
      const thread = this.deps.agentStore.getThreadById(row.thread_id);
      if (!thread || thread.archivedAt) throw new SecretRefusal("That thread is archived or gone.", 404);
      if (row.status !== "open") throw new SecretRefusal("This request was already answered or taken back.", 409);
    } else {
      const targetThreadId = allowCrossThread && explicitThreadId ? explicitThreadId : callerThreadId;
      const thread = this.deps.agentStore.getThreadById(targetThreadId);
      if (!thread || thread.archivedAt) throw new SecretRefusal("That thread is archived or gone.", 404);
      row = this.deps.db.prepare(
        `select id, thread_id, name, status from secret_requests where thread_id = ? and lower(name) = lower(?) and status = 'open' order by created_at desc, rowid desc limit 1`
      ).get(targetThreadId, name!) as { id: string; thread_id: string; name: string; status: string } | null;
      if (!row) throw new SecretRefusal(`No open secret request for ${name}.`, 404);
    }

    const crossThread = row.thread_id !== callerThreadId;
    let appended: AgentMessage | null = null;
    this.deps.db.transaction(() => {
      const updated = this.deps.db.prepare(
        `update secret_requests set status = 'withdrawn', settled_at = ? where id = ? and status = 'open'`
      ).run(new Date().toISOString(), row!.id);
      if (updated.changes !== 1) throw new SecretRefusal("This request was already answered or taken back.", 409);
      if (!crossThread) return;
      const content = {
        type: "text" as const,
        text: `[Secret withdrawn] Request for \`${row!.name}\` was withdrawn by the personal agent.`,
        metadata: secretSettledMetadata(row!.id, row!.name, "withdrawn")
      };
      // Passive settlement note: resting, it lands now where the page and next
      // turn read it; mid-turn, it waits in the mailbox for the next step. Never wakes.
      if (this.deps.isBusy?.(row!.thread_id)) {
        this.deps.agentStore.enqueueMailboxMessage({
          threadId: row!.thread_id,
          role: "user",
          source: "secret",
          sourceThreadId: callerThreadId,
          content,
          triggerTurn: false
        });
        return;
      }
      appended = this.deps.agentStore.appendMessage({
        threadId: row!.thread_id,
        role: "user",
        source: "secret",
        sourceThreadId: callerThreadId,
        content
      });
    })();
    if (appended) {
      this.deps.sse?.emit(SSE_EVENTS.agentMessageAppended, { threadId: row.thread_id, message: appended });
    }
    this.deps.onChanged?.(row.thread_id);
    return { withdrawn: true, requestId: row.id, name: row.name, threadId: row.thread_id };
  }

  /** Lands queued cross-thread withdrawal notes once a busy target finishes its
   *  turn and rests, so the transcript and page show the request withdrawn
   *  without waiting for an unrelated future turn or waking the target. */
  flushQueuedWithdrawals(threadId: string): AgentMessage[] {
    if (this.deps.isBusy?.(threadId)) return [];
    const thread = this.deps.agentStore.getThreadById(threadId);
    if (!thread || thread.archivedAt) return [];
    const flushed: AgentMessage[] = [];
    for (;;) {
      const batch = this.deps.agentStore.drainPassiveMailboxToMessages(threadId, "secret");
      if (batch.length === 0) break;
      for (const message of batch) {
        this.deps.sse?.emit(SSE_EVENTS.agentMessageAppended, { threadId, message });
        flushed.push(message);
      }
    }
    return flushed;
  }

  /** A conversation's requests that wait on the user, oldest first: what its
   *  cards are drawn from, however little of the conversation is loaded. */
  open(threadId: string): SecretRequestDto[] {
    const rows = this.deps.db.prepare(
      `select id, name, purpose, reason, created_at from secret_requests where thread_id = ? and status = 'open' order by created_at, rowid`
    ).all(threadId) as Array<{ id: string; name: string; purpose: string; reason: string; created_at: string }>;
    return rows.map((row) => {
      const kept = this.deps.store.get(row.name);
      return {
        requestId: row.id, name: row.name, for: row.purpose, why: row.reason,
        replaces: kept !== null, replacesUpdatedAt: kept?.updatedAt ?? null, askedAt: row.created_at, dir: shownDir(this.deps.store.dir)
      };
    });
  }

  /** What a conversation's open requests say where the user's attention is gathered. */
  openLines(threadId: string): string[] {
    return (this.deps.db.prepare(`select name from secret_requests where thread_id = ? and status = 'open' order by created_at`).all(threadId) as Array<{ name: string }>)
      .map((row) => secretAskLine(row.name));
  }

  /** All open secret requests grouped by thread id, oldest first per thread. */
  openLinesByThread(): Map<string, string[]> {
    const rows = this.deps.db
      .prepare(`select thread_id, name from secret_requests where status = 'open' order by created_at`)
      .all() as Array<{ thread_id: string; name: string }>;
    const byThread = new Map<string, string[]>();
    for (const row of rows) {
      let lines = byThread.get(row.thread_id);
      if (!lines) {
        lines = [];
        byThread.set(row.thread_id, lines);
      }
      lines.push(secretAskLine(row.name));
    }
    return byThread;
  }
}
