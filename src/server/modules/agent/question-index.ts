import { foldQuestions, type OpenQuestion, type QuestionRow } from "../../../shared/questions.js";

export interface PersistedQuestionState {
  foldedSeq: number;
  messageVersion: number;
  open: OpenQuestion[];
}

/** What the index reads: the store's queries, plus optional bulk/checkpoint hooks. */
export interface QuestionRows {
  /** The rows after `seq` that can open or close a question, oldest first. */
  questionRowsAfter(threadId: string, seq: number): Array<QuestionRow & { seq: number }>;
  /** Seq of the conversation's newest row; 0 for an empty one. */
  lastSeq(threadId: string): number;
  /** Bulk version of `lastSeq`. */
  lastSeqs?(threadIds: readonly string[]): Map<string, number>;
  /** Monotonic version incremented when stored rows are edited, deleted, or inserted out of order. */
  messageVersion?(threadId: string): number;
  /** Bulk version of `messageVersion`. */
  messageVersions?(threadIds: readonly string[]): Map<string, number>;
  /** Persisted checkpoint for `threadId` from `agent_question_state`, if any. */
  loadQuestionState?(threadId: string): PersistedQuestionState | null;
  /** Bulk version of `loadQuestionState`. */
  loadQuestionStates?(threadIds: readonly string[]): Map<string, PersistedQuestionState>;
  /** Persist a folded checkpoint for `threadId` without blocking on external write locks; returns false if skipped. */
  saveQuestionState?(threadId: string, state: PersistedQuestionState): boolean;
  /** Bulk nonblocking version of `saveQuestionState` (single transaction); returns false if write lock is contended. */
  saveQuestionStates?(entries: ReadonlyArray<readonly [string, PersistedQuestionState]>): boolean;
  /** The rows being read may yet be rolled back: a transaction is open. */
  uncommitted(): boolean;
}

interface CachedEntry {
  seq: number;
  version: number;
  open: OpenQuestion[];
  persistedSeq: number;
  persistedVersion: number;
}

/** The open questions of each conversation, kept as the fold of its rows up
 *  to a sequence mark and checkpointed in `agent_question_state`. Every read
 *  folds only rows past the mark (skipping the scan altogether when `lastSeq`
 *  and `messageVersion` have not moved), and cold restarts resume from the
 *  persisted checkpoint instead of scanning every historical message blob.
 *
 *  Inside a transaction it reads without mutating the cache or checkpoint:
 *  rows written there may be rolled back. */
export class QuestionIndex {
  private readonly byThread = new Map<string, CachedEntry>();

  constructor(private readonly rows: QuestionRows) {}

  open(threadId: string): OpenQuestion[] {
    const version = this.rows.messageVersion?.(threadId) ?? 0;
    const last = this.rows.lastSeq(threadId);
    const pending: Array<[string, PersistedQuestionState]> = [];
    const open = this.foldOne(threadId, last, version, undefined, pending);
    this.flushPendingCheckpoints(pending);
    return open;
  }

  /** Bulk read for `ManagerThreadService.listForStatus()` / `list()`: resolves
   *  `lastSeq`, `messageVersion`, and cold checkpoints in O(1) queries and
   *  scans `questionRowsAfter` only for threads whose seq or version moved. */
  openMany(threadIds: readonly string[]): Map<string, OpenQuestion[]> {
    const result = new Map<string, OpenQuestion[]>();
    if (threadIds.length === 0) return result;
    const unique = [...new Set(threadIds)];
    const lastByThread = this.rows.lastSeqs ? this.rows.lastSeqs(unique) : null;
    const versionByThread = this.rows.messageVersions ? this.rows.messageVersions(unique) : null;
    const coldIds = unique.filter((id) => !this.byThread.has(id));
    const persistedByThread = coldIds.length > 0 && this.rows.loadQuestionStates
      ? this.rows.loadQuestionStates(coldIds)
      : null;
    const pending: Array<[string, PersistedQuestionState]> = [];
    for (const threadId of unique) {
      const last = lastByThread ? (lastByThread.get(threadId) ?? 0) : this.rows.lastSeq(threadId);
      const version = versionByThread
        ? (versionByThread.get(threadId) ?? 0)
        : (this.rows.messageVersion?.(threadId) ?? 0);
      const preloadedSaved = persistedByThread ? (persistedByThread.get(threadId) ?? null) : undefined;
      result.set(threadId, this.foldOne(threadId, last, version, preloadedSaved, pending));
    }
    this.flushPendingCheckpoints(pending);
    return result;
  }

  forget(threadIds: readonly string[]): void {
    for (const id of threadIds) this.byThread.delete(id);
  }

  private flushPendingCheckpoints(pending: Array<[string, PersistedQuestionState]>): void {
    if (pending.length === 0 || this.rows.uncommitted()) return;
    if (this.rows.saveQuestionStates) {
      if (!this.rows.saveQuestionStates(pending)) return;
      for (const [threadId, state] of pending) {
        const entry = this.byThread.get(threadId);
        if (entry && entry.seq === state.foldedSeq && entry.version === state.messageVersion) {
          entry.persistedSeq = state.foldedSeq;
          entry.persistedVersion = state.messageVersion;
        }
      }
      return;
    }
    if (!this.rows.saveQuestionState) return;
    for (const [threadId, state] of pending) {
      if (!this.rows.saveQuestionState(threadId, state)) break;
      const entry = this.byThread.get(threadId);
      if (entry && entry.seq === state.foldedSeq && entry.version === state.messageVersion) {
        entry.persistedSeq = state.foldedSeq;
        entry.persistedVersion = state.messageVersion;
      }
    }
  }

  private foldOne(
    threadId: string,
    last: number,
    version: number,
    preloadedSaved: PersistedQuestionState | null | undefined,
    pending: Array<[string, PersistedQuestionState]>
  ): OpenQuestion[] {
    const cached = this.byThread.get(threadId);
    if (cached && cached.version === version && last <= cached.seq) {
      if (cached.seq > cached.persistedSeq || cached.version !== cached.persistedVersion) {
        pending.push([threadId, { foldedSeq: cached.seq, messageVersion: cached.version, open: cached.open }]);
      }
      return cached.open;
    }

    let seq = 0;
    let open: OpenQuestion[] = [];
    let persistedSeq = -1;
    let persistedVersion = -1;

    if (cached && cached.version === version) {
      seq = cached.seq;
      open = cached.open;
      persistedSeq = cached.persistedSeq;
      persistedVersion = cached.persistedVersion;
    } else if (!cached) {
      const saved = preloadedSaved !== undefined
        ? preloadedSaved
        : (this.rows.loadQuestionState?.(threadId) ?? null);
      if (saved && saved.messageVersion === version && saved.foldedSeq <= last) {
        seq = saved.foldedSeq;
        open = saved.open;
        persistedSeq = saved.foldedSeq;
        persistedVersion = saved.messageVersion;
      }
    }

    if (last > seq) {
      for (const row of this.rows.questionRowsAfter(threadId, seq)) open = foldQuestions(open, row);
    }

    const nextSeq = Math.max(seq, last);
    if (!this.rows.uncommitted()) {
      this.byThread.set(threadId, { seq: nextSeq, version, open, persistedSeq, persistedVersion });
      if (nextSeq > persistedSeq || version !== persistedVersion) {
        pending.push([threadId, { foldedSeq: nextSeq, messageVersion: version, open }]);
      }
    }
    return open;
  }
}
