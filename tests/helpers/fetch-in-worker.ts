/** A worker that fetches each URL it is sent, with the options sent with it,
 *  and answers with the outcome. */
declare const self: Worker;

export {};

self.onmessage = async (event: MessageEvent<{ url: string; init?: RequestInit }>) => {
  try {
    const response = await fetch(event.data.url, event.data.init);
    self.postMessage({ ok: true, status: response.status });
  } catch (error) {
    self.postMessage({ ok: false, message: error instanceof Error ? error.message : String(error) });
  }
};
self.postMessage({ ready: true });
