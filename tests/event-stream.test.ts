import { expect, test } from "bun:test";
import { mapEventStreamData } from "../src/server/modules/llm/event-stream.js";

test("an event stream's data goes through the map; event names and ids stay as they came", async () => {
  const response = new Response("event: ping\nid: 7\ndata: {\"n\":1}\n\ndata: plain\n\n", { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
  const mapped = mapEventStreamData(response, (data) => data.toUpperCase());
  expect(mapped.status).toBe(200);
  expect(mapped.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
  expect(await mapped.text()).toBe("event: ping\nid: 7\ndata: {\"N\":1}\n\ndata: PLAIN\n\n");
});
