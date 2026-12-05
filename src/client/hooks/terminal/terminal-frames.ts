type TerminalFrame = string | Blob | ArrayBuffer | ArrayBufferView;

/** High-water mark for unparsed characters queued inside xterm's internal
 *  WriteBuffer (whose hard throw limit is 50,000,000 characters). Normal
 *  bursts and DECSET 2026 synchronized rebuilds stay well under this cap and
 *  enter xterm synchronously; a background tab whose timers are throttled
 *  pauses above this mark until earlier writes finish parsing. */
export const MAX_IN_FLIGHT_WRITE_CHARS = 16 * 1024 * 1024;

export interface TerminalWriteQueue {
  inFlight: number;
  inFlightChars: number;
  drained: Promise<void>;
  resolveDrained: (() => void) | null;
  barrier: Promise<void> | null;
}

export function createTerminalWriteQueue(): TerminalWriteQueue {
  return {
    inFlight: 0,
    inFlightChars: 0,
    drained: Promise.resolve(),
    resolveDrained: null,
    barrier: null
  };
}

/**
 * One socket's incoming frames, decoded and handed to the terminal in order.
 *
 * The server opens every connection with an authoritative capture of the
 * pane (history included, sent as a text frame) and then streams live bytes
 * (binary frames). A socket that replaces an earlier one therefore passes
 * `resetFirst`: the terminal is reset right before the first capture, so it
 * replaces what the old connection drew instead of repeating below it, and
 * the old screen stays up until then. Only a capture triggers the reset:
 * when the server could not take one it sends live bytes straight away, and
 * clearing the old screen for those would leave a fragment.
 *
 * Resetting also returns input modes (mouse reporting, bracketed paste) to
 * their defaults — exactly the state a freshly opened terminal starts from,
 * since the capture does not carry them either.
 *
 * Data frames go straight to `write` synchronously so xterm's internal write
 * buffer can batch bursts (including DECSET 2026 synchronized output) in a
 * single timer pass. Only synchronous terminal operations (`reset`, `onControl`)
 * that arrive while earlier writes are still unparsed in xterm's buffer,
 * asynchronous `Blob` decodes, or streams that exceed `MAX_IN_FLIGHT_WRITE_CHARS`
 * wait on a barrier first.
 */
export function createTerminalFrameWriter(options: {
  write: (text: string) => void | Promise<void>;
  reset: () => void;
  resetFirst: boolean;
  /** Called for every frame that carried text. */
  onFrame?: () => void;
  /** A message to the terminal itself, not pane output: a text frame that
   *  starts with NUL (no capture of a pane does). Never written. */
  onControl?: (message: unknown) => void;
  /** Shared across a terminal's sockets so a replacement's reset waits for
   *  any write still in xterm's buffer from the previous socket. */
  queue?: TerminalWriteQueue;
}): (frame: TerminalFrame) => Promise<void> {
  let decoder = new TextDecoder();
  let pendingReset = options.resetFirst;
  const q = options.queue ?? createTerminalWriteQueue();

  const armDrained = () => {
    if (q.resolveDrained !== null) return;
    q.drained = new Promise<void>((resolve) => {
      q.resolveDrained = resolve;
    });
  };

  const notifyDrained = () => {
    const resolve = q.resolveDrained;
    q.resolveDrained = null;
    if (q.inFlight > 0) armDrained();
    resolve?.();
  };

  const enqueueWrite = (text: string): Promise<void> => {
    const chars = text.length;
    if (q.inFlight === 0) armDrained();
    q.inFlight += 1;
    q.inFlightChars += chars;
    let done: Promise<void>;
    try {
      done = Promise.resolve(options.write(text));
    } catch (err) {
      q.inFlight -= 1;
      q.inFlightChars -= chars;
      notifyDrained();
      throw err;
    }
    const onDone = () => {
      q.inFlight -= 1;
      q.inFlightChars -= chars;
      notifyDrained();
    };
    done.then(onDone, onDone);
    return done;
  };

  const decodeSyncFrame = (frame: Exclude<TerminalFrame, Blob>): string => {
    if (typeof frame === "string") {
      // Text frames are authoritative snapshots/control responses rather
      // than a continuation of the binary pipe stream.
      decoder = new TextDecoder();
      return frame;
    }
    return decoder.decode(frame, { stream: true });
  };

  return (frame) => {
    const isControl = typeof frame === "string" && frame.charCodeAt(0) === 0;
    let predecoded: string | null = null;

    if (q.barrier === null && !(frame instanceof Blob)) {
      if (isControl) {
        if (q.inFlight === 0) {
          try {
            options.onControl?.(JSON.parse(frame.slice(1)));
          } catch { /* not one this page knows */ }
          return Promise.resolve();
        }
      } else {
        predecoded = decodeSyncFrame(frame);
        if (!predecoded) return Promise.resolve();
        const needsResetWait = pendingReset && typeof frame === "string" && q.inFlight > 0;
        const needsBackpressure = q.inFlight > 0 && q.inFlightChars + predecoded.length > MAX_IN_FLIGHT_WRITE_CHARS;
        if (!needsResetWait && !needsBackpressure) {
          if (pendingReset && typeof frame === "string") {
            pendingReset = false;
            options.reset();
          }
          options.onFrame?.();
          return enqueueWrite(predecoded);
        }
      }
    }

    const prevBarrier = q.barrier ?? Promise.resolve();
    let releaseBarrier!: () => void;
    const nextBarrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    q.barrier = nextBarrier;
    const finishBarrier = () => {
      if (q.barrier === nextBarrier) q.barrier = null;
      releaseBarrier();
    };

    return (async () => {
      try {
        await prevBarrier;
        if (isControl) {
          while (q.inFlight > 0) await q.drained;
          try {
            options.onControl?.(JSON.parse(frame.slice(1)));
          } catch { /* not one this page knows */ }
          return;
        }
        const text = predecoded !== null
          ? predecoded
          : frame instanceof Blob
            ? decoder.decode(new Uint8Array(await frame.arrayBuffer()), { stream: true })
            : decodeSyncFrame(frame);
        if (!text) return;
        if (pendingReset && typeof frame === "string") {
          while (q.inFlight > 0) await q.drained;
          pendingReset = false;
          options.reset();
        } else {
          while (q.inFlight > 0 && q.inFlightChars + text.length > MAX_IN_FLIGHT_WRITE_CHARS) {
            await q.drained;
          }
        }
        options.onFrame?.();
        const writeDone = enqueueWrite(text);
        finishBarrier();
        await writeDone;
      } finally {
        finishBarrier();
      }
    })();
  };
}
