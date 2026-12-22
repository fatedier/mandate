import { describe, expect, test } from "bun:test";
import {
  connectTerminal, type TerminalConnectionStatus, type TerminalSocket
} from "../../src/client/hooks/terminal/terminal-reconnect.js";

class FakeSocket implements TerminalSocket {
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  closedWith: number | null = null;
  constructor(readonly attempt: number) {}
  open() { this.readyState = 1; this.onopen?.({} as Event); }
  drop(code = 1006) { this.readyState = 3; this.onerror?.({} as Event); this.onclose?.({ code } as CloseEvent); }
  close(code?: number) { this.closedWith = code ?? null; this.readyState = 3; }
}

/** Timers that only fire when the test says so, in due order. */
function manualTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; callback: () => void }>();
  return {
    timers: {
      set: (callback: () => void, ms: number) => { const id = nextId++; pending.set(id, { at: now + ms, callback }); return id; },
      clear: (handle: unknown) => { pending.delete(handle as number); }
    },
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]);
        now = due[1].at;
        due[1].callback();
      }
      now = until;
    },
    pendingDelays: () => [...pending.values()].map((t) => t.at - now)
  };
}

function setup() {
  const clock = manualTimers();
  const sockets: FakeSocket[] = [];
  const statuses: TerminalConnectionStatus[] = [];
  const opened: number[] = [];
  const connection = connectTerminal({
    open: (attempt) => { const socket = new FakeSocket(attempt); sockets.push(socket); return socket; },
    onOpen: (_socket, attempt) => opened.push(attempt),
    onStatus: (status) => statuses.push(status),
    timers: clock.timers
  });
  const last = () => sockets.at(-1)!;
  return { clock, sockets, statuses, opened, connection, last };
}

describe("connectTerminal", () => {
  test("a rejected request (1008) is an error and is not retried", () => {
    const { clock, sockets, statuses, last } = setup();
    last().drop(1008);
    clock.advance(60_000);
    expect(statuses.at(-1)).toBe("error");
    expect(sockets).toHaveLength(1);
  });

  test("reconnectNow skips a pending backoff, and does nothing while connected", () => {
    const { clock, sockets, connection, last } = setup();
    last().open();
    connection.reconnectNow();
    expect(sockets).toHaveLength(1);
    last().drop(1006); clock.advance(500);
    last().drop(1006);
    expect(clock.pendingDelays()).toEqual([1_000]);
    connection.reconnectNow();
    expect(sockets).toHaveLength(3);
    expect(clock.pendingDelays()).toEqual([]);
  });

});
