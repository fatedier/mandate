import { expect, test } from "bun:test";
import { streamText } from "ai";
import {
  CodexHttpError,
  CodexTransportError,
  codexHttpErrorFromResponse,
  codexTransportErrorFromCause,
  CODEX_TOOL_NAMESPACE,
  normalizeCodexResponsesRequest,
  createCodexOAuthLanguageModel
} from "../src/server/modules/codex/codex-oauth-provider.js";
import { getCodexAuthProfile } from "../src/server/modules/codex/codex-auth-store.js";
import { collectStream } from "../src/server/modules/agent/stream-collector.js";
import { codexAuthStore, codexEvents, codexSse, codexTestModel, signInChatGptForTest } from "./helpers/codex.js";

test("Codex OAuth provider moves system input into instructions", () => {
  const next = normalizeCodexResponsesRequest({
    method: "POST",
    body: JSON.stringify({
      model: "gpt-5.5",
      input: [
        { role: "developer", content: "Developer prompt" },
        { role: "system", content: [{ type: "input_text", text: "System prompt" }] },
        { role: "user", content: [{ type: "input_text", text: "hello" }] }
      ],
      stream: true
    })
  });

  const payload = JSON.parse(next?.body as string);
  expect(payload.instructions).toBe("Developer prompt\n\nSystem prompt");
  expect(payload.store).toBe(false);
  expect(payload.input).toEqual([
    { role: "user", content: [{ type: "input_text", text: "hello" }] }
  ]);
});

test("Codex OAuth provider preserves existing instructions", () => {
  const next = normalizeCodexResponsesRequest({
    body: JSON.stringify({
      input: [
        { role: "developer", content: "Developer prompt" },
        { role: "user", content: [{ type: "input_text", text: "hello" }] }
      ],
      instructions: "Existing instructions"
    })
  });

  const payload = JSON.parse(next?.body as string);
  expect(payload.instructions).toBe("Existing instructions\n\nDeveloper prompt");
  expect(payload.store).toBe(false);
});

test("Codex OAuth provider injects service tier", () => {
  const next = normalizeCodexResponsesRequest({
    body: JSON.stringify({
      input: [
        { role: "user", content: [{ type: "input_text", text: "hello" }] }
      ],
      service_tier: "flex"
    })
  }, "priority");

  const payload = JSON.parse(next?.body as string);
  expect(payload.service_tier).toBe("priority");
});

test("a ChatGPT plan's step sends Ultrafast as chosen", () => {
  const next = normalizeCodexResponsesRequest({
    body: JSON.stringify({ input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }] })
  }, "ultrafast");
  expect(JSON.parse(next?.body as string).service_tier).toBe("ultrafast");
});

test("Codex OAuth provider preserves existing service tier", () => {
  const next = normalizeCodexResponsesRequest({
    body: JSON.stringify({
      input: [
        { role: "user", content: [{ type: "input_text", text: "hello" }] }
      ],
      service_tier: "priority"
    })
  });

  const payload = JSON.parse(next?.body as string);
  expect(payload.service_tier).toBe("priority");
});

test("Codex OAuth provider leaves non-JSON bodies unchanged", () => {
  const init = {
    body: "invalid JSON"
  };
  expect(normalizeCodexResponsesRequest(init)).toBe(init);
});

test("Codex HTTP errors carry structured metadata without relying on stack text", async () => {
  const error = await codexHttpErrorFromResponse(new Response(JSON.stringify({
    error: { message: "upstream unavailable" }
  }), {
    status: 503,
    statusText: "Service Unavailable",
    headers: { "x-oai-request-id": "req_123" }
  }));

  expect(error).toBeInstanceOf(CodexHttpError);
  expect(error).toMatchObject({
    name: "CodexHttpError",
    code: "codex_http_503",
    status: 503,
    statusCode: 503,
    requestId: "req_123",
    detail: "upstream unavailable"
  });
  expect(error.message).toBe("ChatGPT plan API HTTP 503 Service Unavailable: upstream unavailable: request_id=req_123");
});

test("the ChatGPT plan route is not sent the request fields it rejects, and always streams", () => {
  const unsupported = {
    background: false, conversation: "conv_1", max_output_tokens: 1000, max_tool_calls: 4, metadata: { a: "b" },
    moderation: "auto", multi_agent: true, prompt: { id: "pmpt_1" }, prompt_cache_retention: "24h",
    safety_identifier: "user-hash", temperature: 0.2, top_logprobs: 2, top_p: 0.9, truncation: "auto",
    user: "user-1", previous_response_id: "resp_0"
  };
  const next = normalizeCodexResponsesRequest({
    body: JSON.stringify({
      model: "gpt-5.5",
      input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }],
      stream: false,
      reasoning: { effort: "high" },
      prompt_cache_key: "thread-1",
      ...unsupported
    })
  });
  const payload = JSON.parse(next?.body as string);
  for (const field of Object.keys(unsupported)) expect([field, field in payload]).toEqual([field, false]);
  expect(payload).toMatchObject({
    model: "gpt-5.5", stream: true, store: false, reasoning: { effort: "high" }, prompt_cache_key: "thread-1"
  });
});

test("function tools go out inside Mandate's namespace; other tools stay beside it", () => {
  const lookup = { type: "function", name: "lookup", description: "Look up", parameters: { type: "object" }, strict: false };
  const echo = { type: "function", name: "echo", parameters: { type: "object" }, strict: false };
  const search = { type: "web_search" };
  const next = normalizeCodexResponsesRequest({
    body: JSON.stringify({ input: [], tools: [lookup, search, echo], tool_choice: "auto" })
  });
  const payload = JSON.parse(next?.body as string);
  expect(CODEX_TOOL_NAMESPACE).toEqual({ name: "mandate", description: "Tools for this conversation." });
  expect(payload.tools).toEqual([
    { type: "namespace", name: "mandate", description: "Tools for this conversation.", tools: [lookup, echo] },
    search
  ]);
  expect(payload.tool_choice).toBe("auto");

  const noFunctions = JSON.parse(normalizeCodexResponsesRequest({ body: JSON.stringify({ input: [], tools: [search] }) })?.body as string);
  expect(noFunctions.tools).toEqual([search]);
  const noTools = JSON.parse(normalizeCodexResponsesRequest({ body: JSON.stringify({ input: [] }) })?.body as string);
  expect(noTools.tools).toBeUndefined();
});

test("a replayed function call names Mandate's namespace unless it names its own", () => {
  const next = normalizeCodexResponsesRequest({
    body: JSON.stringify({
      input: [
        { role: "user", content: [{ type: "input_text", text: "hello" }] },
        { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: "{}" },
        { type: "function_call_output", call_id: "call_1", output: "found" },
        { type: "function_call", call_id: "call_2", name: "other", arguments: "{}", namespace: "elsewhere" }
      ]
    })
  });
  const payload = JSON.parse(next?.body as string);
  expect(payload.input.slice(1)).toEqual([
    { type: "function_call", call_id: "call_1", name: "lookup", arguments: "{}", namespace: "mandate" },
    { type: "function_call_output", call_id: "call_1", output: "found" },
    { type: "function_call", call_id: "call_2", name: "other", arguments: "{}", namespace: "elsewhere" }
  ]);
});

test("a plan refusal's error code stays in the HTTP error's words", async () => {
  const error = await codexHttpErrorFromResponse(new Response(JSON.stringify({
    error: { code: "subscription_sharing_usage_limit_exceeded", message: "You have reached your plan's usage limit.", param: null }
  }), { status: 429, statusText: "Too Many Requests" }));
  expect(error.detail).toBe("subscription_sharing_usage_limit_exceeded: You have reached your plan's usage limit.");
  expect(error.message).toBe("ChatGPT plan API HTTP 429 Too Many Requests: subscription_sharing_usage_limit_exceeded: You have reached your plan's usage limit.");
  // An empty code is no code.
  const bare = await codexHttpErrorFromResponse(new Response(JSON.stringify({ error: { code: "", message: "plain words" } }), { status: 400 }));
  expect(bare.detail).toBe("plain words");
  const param = await codexHttpErrorFromResponse(new Response(JSON.stringify({ error: { code: "unsupported_parameter", message: "nope", param: "top_p" } }), { status: 400 }));
  expect([param.detail, param.param]).toEqual(["unsupported_parameter: nope", "top_p"]);
});

test("Codex requests carry the plan's bearer token and Mandate's user agent, and no Codex CLI headers", async () => {
  let sent: { url: string; headers: Headers } | null = null;
  const model = codexTestModel({
    async fetch(input, init) {
      sent = { url: String(input), headers: new Headers(init?.headers) };
      return codexSse(codexEvents({ text: "ok" }));
    }
  });
  await collectStream(streamText({ model, prompt: "hello", maxRetries: 0 }).fullStream);
  expect(sent!.url).toBe("https://api.openai.com/v1/responses");
  expect(sent!.headers.get("authorization")).toBe("Bearer test-access");
  expect(sent!.headers.get("user-agent")).toBe("mandate/0.1.0");
  expect(sent!.headers.has("originator")).toBe(false);
  expect(sent!.headers.has("chatgpt-account-id")).toBe(false);
  expect(sent!.headers.has("session-id")).toBe(false);
  expect(sent!.headers.has("session_id")).toBe(false);
  expect(sent!.headers.has("thread-id")).toBe(false);
  expect(sent!.headers.has("x-client-request-id")).toBe(false);
  expect(sent!.headers.has("x-codex-turn-state")).toBe(false);
});

test("normalizeCodexResponsesRequest derives session affinity headers from prompt_cache_key and clamps to 64 code points", () => {
  const overlong = `  thr_${"a".repeat(60)}_extra  `;
  const expectedKey = `thr_${"a".repeat(60)}`;
  expect(expectedKey).toHaveLength(64);

  const next = normalizeCodexResponsesRequest({
    headers: { "session-id": "caller-session", "x-custom": "kept" },
    body: JSON.stringify({
      input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }],
      prompt_cache_key: overlong
    })
  });
  const payload = JSON.parse(next?.body as string);
  const headers = new Headers(next?.headers);
  expect(payload.prompt_cache_key).toBe(expectedKey);
  expect(headers.get("session-id")).toBe("caller-session");
  expect(headers.get("session_id")).toBe(expectedKey);
  expect(headers.get("thread-id")).toBe(expectedKey);
  expect(headers.get("x-client-request-id")).toBe(expectedKey);
  expect(headers.get("x-custom")).toBe("kept");

  const nonAscii = normalizeCodexResponsesRequest({
    body: JSON.stringify({
      input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }],
      prompt_cache_key: `thr_${"a".repeat(59)}🙂extra`
    })
  });
  const nonAsciiPayload = JSON.parse(nonAscii?.body as string);
  const nonAsciiHeaders = new Headers(nonAscii?.headers);
  expect(nonAsciiPayload.prompt_cache_key).toBe(`thr_${"a".repeat(59)}🙂`);
  expect(nonAsciiHeaders.get("session-id")).toHaveLength(64);
  expect(nonAsciiHeaders.get("session_id")).toBe(nonAsciiHeaders.get("session-id"));

  const blank = normalizeCodexResponsesRequest({
    body: JSON.stringify({
      input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }],
      prompt_cache_key: "   "
    })
  });
  const blankPayload = JSON.parse(blank?.body as string);
  const blankHeaders = new Headers(blank?.headers);
  expect("prompt_cache_key" in blankPayload).toBe(false);
  expect(blankHeaders.has("session-id")).toBe(false);
  expect(blankHeaders.has("session_id")).toBe(false);
  expect(blankHeaders.has("thread-id")).toBe(false);
  expect(blankHeaders.has("x-client-request-id")).toBe(false);
});

test("Codex requests send session affinity headers from promptCacheKey and never send x-codex-turn-state", async () => {
  const store = codexAuthStore();
  const requests: Array<{ headers: Headers; body: any }> = [];
  let nextStatus = 401;
  const model = createCodexOAuthLanguageModel({
    providerName: "codex",
    model: "gpt-5.5",
    authStore: store,
    httpClient: {
      async fetch(input, init) {
        if (String(input).endsWith("/oauth/token")) {
          return Response.json({ access_token: "refreshed-access", expires_in: 3600 });
        }
        requests.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
        if (nextStatus !== 200) {
          const status = nextStatus;
          nextStatus = 200;
          return new Response("expired", { status });
        }
        return new Response(codexSse(codexEvents({
          id: String(requests.length),
          ...(requests.length === 2
            ? { toolCall: { callId: "call_1", name: "check", args: "{}" } }
            : { text: "ok" })
        })).body, {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "x-codex-turn-state": "ts_should_not_be_replayed"
          }
        });
      }
    }
  });

  const first = streamText({
    model,
    prompt: "one",
    maxRetries: 0,
    providerOptions: { openai: { promptCacheKey: "thr_1" } }
  });
  await collectStream(first.fullStream);
  expect(requests).toHaveLength(2);
  for (const req of requests) {
    expect(req.body.prompt_cache_key).toBe("thr_1");
    expect(req.headers.get("session-id")).toBe("thr_1");
    expect(req.headers.get("session_id")).toBe("thr_1");
    expect(req.headers.get("thread-id")).toBe("thr_1");
    expect(req.headers.get("x-client-request-id")).toBe("thr_1");
    expect(req.headers.has("x-codex-turn-state")).toBe(false);
  }

  const second = streamText({
    model,
    messages: [
      { role: "user", content: "one" },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "call_1", toolName: "check", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "call_1", toolName: "check", output: { type: "text", value: "ok" } }] }
    ],
    maxRetries: 0,
    providerOptions: { openai: { promptCacheKey: "thr_1" } }
  });
  await collectStream(second.fullStream);
  expect(requests).toHaveLength(3);
  expect(requests[2]!.headers.get("session-id")).toBe("thr_1");
  expect(requests[2]!.headers.get("session_id")).toBe("thr_1");
  expect(requests[2]!.headers.get("thread-id")).toBe("thr_1");
  expect(requests[2]!.headers.get("x-client-request-id")).toBe("thr_1");
  expect(requests[2]!.headers.has("x-codex-turn-state")).toBe(false);
});

test("Codex 401 recovery refuses tokens that now belong to another ChatGPT account", async () => {
  const store = codexAuthStore();
  let requests = 0;
  const model = createCodexOAuthLanguageModel({
    providerName: "codex", model: "gpt-5.5", authStore: store,
    httpClient: { async fetch() {
      requests++;
      // Another account signs in on the same client while the request is out.
      signInChatGptForTest("codex", store, { access_token: "other-access", refresh_token: "other-refresh" }, { subject: "user-other" });
      return new Response("expired", { status: 401 });
    } }
  });
  const stream = streamText({ model, prompt: "hello", maxRetries: 0, onError() {} });
  await expect(collectStream(stream.fullStream)).rejects.toThrow(/ChatGPT account changed during request recovery/);
  expect(requests).toBe(1);
});
test("Codex transport errors compact DOMException causes", () => {
  const error = codexTransportErrorFromCause(
    new DOMException("The operation timed out.", "TimeoutError")
  );

  expect(error).toBeInstanceOf(CodexTransportError);
  expect(error.name).toBe("CodexTransportError");
  expect(error.message).toBe("Codex request failed: The operation timed out. (TimeoutError code=23)");
});

for (const baseURL of [undefined, "https://relay.example.test/forward/"]) {
  for (const store of [undefined, true]) {
    test(`Codex SDK request replays encrypted reasoning and phase with store=${store}, baseURL=${baseURL}`, async () => {
      const requests: Array<{ url: string; body: any }> = [];
      const model = codexTestModel({
        async fetch(input, init) {
          requests.push({ url: String(input), body: JSON.parse(String(init?.body)) });
          return codexSse(codexEvents({
            id: String(requests.length), text: "Checking", phase: "commentary", encryptedReasoning: "encrypted-state"
          }));
        }
      }, baseURL);
      const first = streamText({ model, prompt: "hello", maxRetries: 0 });
      await collectStream(first.fullStream);
      const history = await first.responseMessages;
      const second = streamText({
        model, system: "system instructions", maxRetries: 0,
        messages: [{ role: "user", content: "hello" }, ...history, { role: "user", content: "continue" }],
        providerOptions: { openai: { store, promptCacheKey: "thread-1", include: ["message.output_text.logprobs"] } }
      });
      await collectStream(second.fullStream);
      expect(requests).toHaveLength(2);
      expect(requests[1]!.url).toBe(`${baseURL?.replace(/\/+$/, "") ?? "https://api.openai.com/v1"}/responses`);
      const body = requests[1]!.body;
      expect(body.store).toBe(false);
      expect(body.stream).toBe(true);
      expect(body.instructions).toBe("system instructions");
      expect(body.prompt_cache_key).toBe("thread-1");
      expect(body.include).toContain("reasoning.encrypted_content");
      expect(body.include).toContain("message.output_text.logprobs");
      expect(body.input.some((item: any) => item.type === "item_reference")).toBe(false);
      expect(body.input.find((item: any) => item.type === "reasoning")).toEqual({
        type: "reasoning", encrypted_content: "encrypted-state", summary: []
      });
      const assistant = body.input.find((item: any) => item.role === "assistant");
      expect(assistant.phase).toBe("commentary");
      expect(assistant.id).toBeUndefined();
      expect(requests[0]!.body.instructions.length).toBeGreaterThan(0);
    });
  }
}

test("Codex provider refreshes a locally valid token once after 401 and replays the same request", async () => {
  const store = codexAuthStore();
  const requests: Array<{ body: unknown; headers: Headers }> = [];
  let refreshes = 0;
  const model = createCodexOAuthLanguageModel({
    providerName: "codex", model: "gpt-5.5", authStore: store,
    httpClient: {
      async fetch(input, init) {
        if (String(input).endsWith("/oauth/token")) {
          refreshes++;
          expect(String(init?.body)).toContain("refresh_token=test-refresh");
          return Response.json({ access_token: "new-access", expires_in: 3600 });
        }
        requests.push({ body: init?.body, headers: new Headers(init?.headers) });
        return requests.length === 1 ? new Response("unauthorized", { status: 401 })
          : codexSse(codexEvents({ text: "recovered" }));
      }
    }
  });
  const result = await collectStream(streamText({ model, prompt: "hello", maxRetries: 0 }).fullStream);
  expect(result.text).toBe("recovered");
  expect(refreshes).toBe(1);
  expect(requests).toHaveLength(2);
  expect(requests[0]!.body).toBe(requests[1]!.body);
  expect(requests[0]!.headers.get("authorization")).toBe("Bearer test-access");
  expect(requests[1]!.headers.get("authorization")).toBe("Bearer new-access");
  expect(getCodexAuthProfile("codex", store)?.refresh).toBe("test-refresh");
});

test("Codex provider stops after one 401 recovery and preserves the final HTTP error", async () => {
  let refreshes = 0;
  let requests = 0;
  const model = codexTestModel({
    async fetch(input) {
      if (String(input).endsWith("/oauth/token")) {
        refreshes++;
        return Response.json({ access_token: "new-access", refresh_token: "new-refresh" });
      }
      requests++;
      return new Response("still unauthorized", { status: 401, headers: { "x-oai-request-id": "req-final" } });
    }
  });
  const stream = streamText({ model, prompt: "hello", maxRetries: 0, onError() {} });
  await expect(collectStream(stream.fullStream)).rejects.toThrow(/still unauthorized.*req-final/);
  expect(refreshes).toBe(1);
  expect(requests).toBe(2);
});

test("Codex provider does not refresh on non-401 failures", async () => {
  let requests = 0;
  const model = codexTestModel({
    async fetch(input) {
      expect(String(input)).not.toContain("/oauth/token");
      requests++;
      return new Response("overloaded", { status: 429 });
    }
  });
  const stream = streamText({ model, prompt: "hello", maxRetries: 0, onError() {} });
  await expect(collectStream(stream.fullStream)).rejects.toThrow(/overloaded/);
  expect(requests).toBe(1);
});

test("Codex concurrent 401 responses share a single token refresh", async () => {
  const issued = Promise.withResolvers<void>();
  const refreshStarted = Promise.withResolvers<void>();
  const releaseRefresh = Promise.withResolvers<void>();
  let rejected = 0;
  let recovered = 0;
  let refreshes = 0;
  const model = codexTestModel({
    async fetch(input, init) {
      if (String(input).endsWith("/oauth/token")) {
        refreshes++;
        refreshStarted.resolve();
        await releaseRefresh.promise;
        return Response.json({ access_token: "rotated-access", refresh_token: "rotated-refresh" });
      }
      if (new Headers(init?.headers).get("authorization") === "Bearer test-access") {
        if (++rejected === 2) issued.resolve();
        return new Response("expired", { status: 401 });
      }
      recovered++;
      return codexSse(codexEvents({ text: "recovered" }));
    }
  });
  const pending = ["one", "two"].map(prompt => collectStream(streamText({ model, prompt, maxRetries: 0 }).fullStream));
  await issued.promise;
  await refreshStarted.promise;
  releaseRefresh.resolve();
  expect((await Promise.all(pending)).map(result => result.text)).toEqual(["recovered", "recovered"]);
  expect(rejected).toBe(2);
  expect(recovered).toBe(2);
  expect(refreshes).toBe(1);
});

for (const mode of ["expired", "401"] as const) {
  test(`Codex caller can cancel during a shared ${mode} refresh without canceling its peer`, async () => {
    const authStore = codexAuthStore();
    if (mode === "expired") {
      const data = authStore.read();
      (data.profiles!["codex:default"] as { expiresAt: number }).expiresAt = 0;
      authStore.write(data);
    }
    const refreshStarted = Promise.withResolvers<void>();
    const releaseRefresh = Promise.withResolvers<void>();
    const abort = new AbortController();
    let refreshSignal: AbortSignal | null | undefined;
    let refreshes = 0;
    let recovered = 0;
    const model = createCodexOAuthLanguageModel({
      providerName: "codex", model: "gpt-5.5", authStore,
      httpClient: { async fetch(input, init) {
        if (String(input).endsWith("/oauth/token")) {
          refreshes++;
          refreshSignal = init?.signal;
          refreshStarted.resolve();
          await releaseRefresh.promise;
          return Response.json({ access_token: "rotated-access", refresh_token: "rotated-refresh" });
        }
        if (new Headers(init?.headers).get("authorization") === "Bearer test-access") {
          return new Response("expired", { status: 401 });
        }
        recovered++;
        return codexSse(codexEvents({ text: "recovered" }));
      } }
    });
    let canceled: unknown;
    const first = collectStream(streamText({
      model, prompt: "first", maxRetries: 0, abortSignal: abort.signal, onError() {}
    }).fullStream).catch(error => { canceled = error; });
    await refreshStarted.promise;
    const peer = collectStream(streamText({ model, prompt: "peer", maxRetries: 0 }).fullStream);
    try {
      abort.abort(new Error("user canceled"));
      // Drain the abort event and SDK promise callbacks while refresh remains
      // explicitly blocked; no elapsed-time threshold controls the assertion.
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(canceled).toBeInstanceOf(Error);
      expect(String(canceled)).toContain("user canceled");
      expect(refreshSignal?.aborted).toBe(false);
      expect(recovered).toBe(0);
    } finally {
      releaseRefresh.resolve();
    }
    await first;
    expect((await peer).text).toBe("recovered");
    expect(refreshes).toBe(1);
    expect(recovered).toBe(1);
    expect(getCodexAuthProfile("codex", authStore)?.refresh).toBe("rotated-refresh");
  });
}
