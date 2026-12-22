import { afterEach, setSystemTime, test } from "bun:test";
import type { Page } from "playwright";
import { trackRequests } from "../e2e/helpers/settle.js";

// The wait the touch-target checks make before they measure a page: until no
// request is in flight and every stream has its initial state. It gave up
// with "still loading after 5s" milliseconds into a wait, naming a request
// that had begun a moment before: once the page looked idle it read the page
// a second time, and took a request begun between the two readings for one
// that had outlasted the five seconds. A page that searches as its address
// changes begins such a request just then.

afterEach(() => setSystemTime());

type Handler = (request: unknown) => void;

/** A page as the wait sees it: the events it listens to, and its reads of
 *  the page, each of which finds every stream with its initial state.
 *  `beforeRead` runs as each read is made, with its number from 1; a promise
 *  it returns holds that read until it resolves. A wait that never ends is
 *  stopped at its hundredth read, so it fails and says so. */
function fakePage(beforeRead: (read: number, page: { begin(url: string): unknown; end(request: unknown): void }) => void | Promise<void> = () => {}) {
  const handlers = new Map<string, Handler[]>();
  const emit = (name: string, request: unknown) => { for (const handler of handlers.get(name) ?? []) handler(request); };
  const control = {
    begin(url: string) {
      const request = { resourceType: () => "fetch", url: () => url };
      emit("request", request);
      return request;
    },
    end(request: unknown) { emit("requestfinished", request); },
    fail(request: unknown) { emit("requestfailed", request); }
  };
  let reads = 0;
  const page = {
    on(name: string, handler: Handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    async addInitScript() {},
    async evaluate() {
      reads += 1;
      if (reads > 100) throw new Error("the wait read the page a hundred times without ending");
      await beforeRead(reads, control);
      return { opened: 1, hydrated: 1 };
    }
  };
  return { page: page as unknown as Page, control, reads: () => reads };
}

test("a request that fails is no longer in flight, as one that is answered", async () => {
  const { page, control } = fakePage((read) => {
    if (read === 2) control.fail(aborted);
  });
  const requests = await trackRequests(page);
  const aborted = control.begin("http://127.0.0.1:1/api/memory/entries?q=pro");
  await requests.idle();
});
