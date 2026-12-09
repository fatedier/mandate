import { afterEach, describe, expect, test } from "bun:test";
import * as net from "node:net";
import {
  PROVIDER_PROXY_DIRECT,
  isValidProviderProxy,
  normalizeProviderProxy,
  providerProxyModeOf,
  sanitizeProviderProxy
} from "../src/shared/settings.js";
import { redactSecrets } from "../src/server/platform/text/text.js";
import {
  LocalProxyBridge,
  resolveBunProxyOption
} from "../src/server/platform/http/proxy-bridge.js";
import { createProxyFetch, createProxyHttpClient } from "../src/server/platform/http/proxy-fetch.js";
import { MANDATE_USER_AGENT } from "../src/server/platform/http/user-agent.js";

interface MockSocks5Options {
  username?: string;
  password?: string;
  /** Optional delay before replying to the initial SOCKS5 greeting (tests upload backpressure). */
  greetingDelayMs?: number;
  /** Optional host override so hostname ATYP 0x03 targets can be routed to a local server. */
  resolveHost?: (host: string) => string;
}

interface MockSocks5Server {
  port: number;
  requests: Array<{ atyp: number; host: string; port: number; authedUser?: string }>;
  stop(): void;
}

/** Minimal in-process RFC 1928 / RFC 1929 SOCKS5 server over node:net for deterministic tests. */
function startMockSocks5Server(opts: MockSocks5Options = {}): MockSocks5Server {
  const requireAuth = opts.username !== undefined || opts.password !== undefined;
  const requests: MockSocks5Server["requests"] = [];
  const active = new Set<net.Socket>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const server = net.createServer((socket) => {
    active.add(socket);
    let stage: "greeting" | "auth" | "request" | "tunnel" | "closed" = "greeting";
    let buf: Buffer = Buffer.alloc(0);
    let authedUser: string | undefined;

    socket.on("error", () => {
      stage = "closed";
      socket.destroy();
    });
    socket.on("close", () => {
      active.delete(socket);
      stage = "closed";
    });

    const onData = (raw: Buffer | string) => {
      if (stage === "closed" || stage === "tunnel") return;
      const chunk = typeof raw === "string" ? Buffer.from(raw, "latin1") : raw;
      buf = buf.byteLength === 0 ? chunk : Buffer.concat([buf, chunk]);

      if (stage === "greeting") {
        if (buf.byteLength < 2) return;
        const nMethods = buf[1]!;
        if (buf.byteLength < 2 + nMethods) return;
        const methods = buf.subarray(2, 2 + nMethods);
        buf = buf.subarray(2 + nMethods);
        const respondGreeting = () => {
          if (socket.destroyed) return;
          if (requireAuth) {
            if (!methods.includes(0x02)) {
              socket.end(Buffer.from([0x05, 0xff]));
              stage = "closed";
              return;
            }
            stage = "auth";
            socket.write(Buffer.from([0x05, 0x02]));
          } else {
            stage = "request";
            socket.write(Buffer.from([0x05, 0x00]));
          }
        };
        if (opts.greetingDelayMs && opts.greetingDelayMs > 0) {
          const timer = setTimeout(() => {
            timers.delete(timer);
            respondGreeting();
          }, opts.greetingDelayMs);
          timers.add(timer);
        } else {
          respondGreeting();
        }
        return;
      }

      if (stage === "auth") {
        if (buf.byteLength < 2) return;
        const uLen = buf[1]!;
        if (buf.byteLength < 3 + uLen) return;
        const pLen = buf[2 + uLen]!;
        if (buf.byteLength < 3 + uLen + pLen) return;
        const user = buf.subarray(2, 2 + uLen).toString("utf8");
        const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString("utf8");
        buf = buf.subarray(3 + uLen + pLen);
        if (user !== (opts.username ?? "") || pass !== (opts.password ?? "")) {
          socket.end(Buffer.from([0x01, 0x01]));
          stage = "closed";
          return;
        }
        authedUser = user;
        stage = "request";
        socket.write(Buffer.from([0x01, 0x00]));
        return;
      }

      if (stage === "request") {
        if (buf.byteLength < 4) return;
        const atyp = buf[3]!;
        let host = "";
        let portOffset = 0;
        if (atyp === 0x01) {
          if (buf.byteLength < 10) return;
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          portOffset = 8;
        } else if (atyp === 0x03) {
          if (buf.byteLength < 5) return;
          const len = buf[4]!;
          if (buf.byteLength < 5 + len + 2) return;
          host = buf.subarray(5, 5 + len).toString("utf8");
          portOffset = 5 + len;
        } else {
          socket.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          stage = "closed";
          return;
        }
        const destPort = buf.readUInt16BE(portOffset);
        const leftover = buf.subarray(portOffset + 2);
        buf = Buffer.alloc(0);
        requests.push({
          atyp,
          host,
          port: destPort,
          ...(authedUser !== undefined ? { authedUser } : {})
        });

        socket.pause();
        socket.removeListener("data", onData);
        const dialHost = opts.resolveHost ? opts.resolveHost(host) : host;
        const remote = net.connect({ host: dialHost, port: destPort });
        active.add(remote);
        remote.on("close", () => active.delete(remote));
        remote.on("error", () => {
          if (stage !== "tunnel") {
            socket.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          } else {
            socket.destroy();
          }
        });
        remote.on("connect", () => {
          stage = "tunnel";
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (leftover.byteLength > 0) remote.write(leftover);
          socket.pipe(remote);
          remote.pipe(socket);
          socket.resume();
        });
      }
    };

    socket.on("data", onData);
  });

  server.listen(0, "127.0.0.1");
  server.unref();
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind mock SOCKS5 server");

  return {
    port: addr.port,
    requests,
    stop() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const s of active) s.destroy();
      active.clear();
      server.close();
    }
  };
}

/** Sends a raw HTTP proxy request directly to the local bridge over 127.0.0.1
 *  without touching or bypassing tests/setup.ts's global fetch network guard. */
function sendProxyHttpRequest(
  bridgePort: number,
  rawRequest: Buffer | string
): Promise<{ statusLine: string; headersText: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const sock = net.connect({ host: "127.0.0.1", port: bridgePort }, () => {
      sock.write(rawRequest);
    });
    sock.on("data", (chunk) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "latin1") : chunk);
    });
    sock.on("end", () => {
      const full = Buffer.concat(chunks);
      const sep = full.indexOf("\r\n\r\n");
      if (sep < 0) {
        resolve({ statusLine: full.toString("latin1"), headersText: "", body: Buffer.alloc(0) });
        return;
      }
      const headersText = full.subarray(0, sep).toString("latin1");
      const statusLine = headersText.split("\r\n")[0] ?? "";
      resolve({ statusLine, headersText, body: full.subarray(sep + 4) });
    });
    sock.on("error", reject);
  });
}

describe("provider proxy validation & sanitization", () => {
  test("accepts empty, direct, HTTP(S), and SOCKS5(h) proxy URLs and rejects invalid inputs", () => {
    expect(isValidProviderProxy("")).toBe(true);
    expect(isValidProviderProxy("direct")).toBe(true);
    expect(isValidProviderProxy("DIRECT")).toBe(true);
    expect(normalizeProviderProxy("  DIRECT  ")).toBe(PROVIDER_PROXY_DIRECT);
    expect(isValidProviderProxy("http://127.0.0.1:7890")).toBe(true);
    expect(isValidProviderProxy("https://proxy.example.com:8443/")).toBe(true);
    expect(isValidProviderProxy("socks5://127.0.0.1:1080")).toBe(true);
    expect(isValidProviderProxy("socks5h://alice:p%40ss@127.0.0.1:1080")).toBe(true);
    expect(isValidProviderProxy("socks5://[::1]:1080")).toBe(true);

    expect(isValidProviderProxy("ftp://127.0.0.1:21")).toBe(false);
    expect(isValidProviderProxy("socks4://127.0.0.1:1080")).toBe(false);
    expect(isValidProviderProxy("http://127.0.0.1:7890/path")).toBe(false);
    expect(isValidProviderProxy("http://127.0.0.1:7890?a=1")).toBe(false);
    expect(isValidProviderProxy("socks5://127.0.0.1:0")).toBe(false);
    expect(isValidProviderProxy("socks5://127.0.0.1:70000")).toBe(false);
    expect(isValidProviderProxy("socks5://user:bad%ZZ@127.0.0.1:1080")).toBe(false);
    expect(isValidProviderProxy(`socks5://u:${"a".repeat(256)}@127.0.0.1:1080`)).toBe(false);
    expect(isValidProviderProxy("http://127.0.0.1:7890\nX-Inject: 1")).toBe(false);
    expect(isValidProviderProxy("not-a-url")).toBe(false);
  });

  test("sanitizeProviderProxy strips embedded userinfo and reports proxyAuthConfigured", () => {
    expect(sanitizeProviderProxy("")).toEqual({ proxy: "", proxyAuthConfigured: false });
    expect(sanitizeProviderProxy("direct")).toEqual({ proxy: "direct", proxyAuthConfigured: false });
    expect(sanitizeProviderProxy("socks5://127.0.0.1:1080")).toEqual({
      proxy: "socks5://127.0.0.1:1080",
      proxyAuthConfigured: false
    });
    expect(sanitizeProviderProxy("socks5://alice:s3cr%40t@127.0.0.1:1080")).toEqual({
      proxy: "socks5://127.0.0.1:1080",
      proxyAuthConfigured: true
    });
    expect(sanitizeProviderProxy("https://user:pass@proxy.example.com:8443/")).toEqual({
      proxy: "https://proxy.example.com:8443",
      proxyAuthConfigured: true
    });
    expect(providerProxyModeOf("")).toBe("system");
    expect(providerProxyModeOf("direct")).toBe("direct");
    expect(providerProxyModeOf("socks5://127.0.0.1:1080")).toBe("custom");
  });

  test("redactSecrets masks full URL userinfo (including unescaped @ in passwords) and Proxy-Authorization headers", () => {
    expect(redactSecrets("connect failed via socks5://alice:s3cr3t@127.0.0.1:1080")).toBe(
      "connect failed via socks5://[REDACTED]@127.0.0.1:1080"
    );
    expect(redactSecrets("http://alice:prefix@private-suffix@proxy.example:3128/")).toBe(
      "http://[REDACTED]@proxy.example:3128/"
    );
    expect(redactSecrets("socks5://alice:p(ass)@127.0.0.1:1080")).toBe(
      "socks5://[REDACTED]@127.0.0.1:1080"
    );
    expect(redactSecrets("socks5://alice:p[a]s;s@127.0.0.1:1080")).toBe(
      "socks5://[REDACTED]@127.0.0.1:1080"
    );
    expect(redactSecrets("http://u:p@proxy.local:7890 and https://api.openai.com/v1/users/foo@bar.com")).toBe(
      "http://[REDACTED]@proxy.local:7890 and https://api.openai.com/v1/users/foo@bar.com"
    );
    expect(redactSecrets("Proxy-Authorization: Basic dXNlcjpwYXNz")).toBe(
      "Proxy-Authorization: Basic [REDACTED]"
    );
    expect(redactSecrets("proxy-authorization: Bearer deadbeef123")).toBe(
      "proxy-authorization: Bearer [REDACTED]"
    );
  });
});

describe("createProxyFetch & createProxyHttpClient wrappers", () => {
  test("injects proxy option and Mandate User-Agent without touching real network", async () => {
    const calls: Array<{ url: string; ua: string | null; proxy: unknown }> = [];
    const stubBase = async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        ua: headers.get("user-agent"),
        proxy: (init as Record<string, unknown> | undefined)?.proxy
      });
      return new Response("ok");
    };

    const directFetch = createProxyFetch(false, stubBase);
    await directFetch("https://api.example.test/v1/models");

    const httpFetch = createProxyFetch("http://127.0.0.1:7890", stubBase);
    await httpFetch("https://api.example.test/v1/chat");

    const bridgeOpt = { url: "http://127.0.0.1:55555", headers: { "Proxy-Authorization": "Bearer tok" } };
    const socksClient = createProxyHttpClient(bridgeOpt, {
      fetch: createProxyFetch(undefined, stubBase)
    });
    await socksClient.fetch("https://api.example.test/v1/embeddings");

    expect(calls).toEqual([
      { url: "https://api.example.test/v1/models", ua: MANDATE_USER_AGENT, proxy: false },
      { url: "https://api.example.test/v1/chat", ua: MANDATE_USER_AGENT, proxy: "http://127.0.0.1:7890" },
      { url: "https://api.example.test/v1/embeddings", ua: MANDATE_USER_AGENT, proxy: bridgeOpt }
    ]);
  });
});

describe("LocalProxyBridge", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
  });

  test("empty, direct, and native http/https proxy URLs bypass the loopback bridge completely", () => {
    const bridge = new LocalProxyBridge();
    cleanups.push(() => bridge.stop());
    expect(resolveBunProxyOption("", bridge)).toBeUndefined();
    expect(resolveBunProxyOption("direct", bridge)).toBe(false);
    expect(resolveBunProxyOption("http://127.0.0.1:7890", bridge)).toBe("http://127.0.0.1:7890");
    expect(resolveBunProxyOption("https://proxy.example.com:8443", bridge)).toBe("https://proxy.example.com:8443");
    expect(bridge.port).toBeNull();
  });

  test("routes plain HTTP requests over multiple SOCKS5 proxies sharing one single bridge port", async () => {
    const received: Array<{ ua: string | null; proxyAuth: string | null; body: string; path: string }> = [];
    const target = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = await req.text();
        received.push({
          ua: req.headers.get("user-agent"),
          proxyAuth: req.headers.get("proxy-authorization"),
          body,
          path: new URL(req.url).pathname
        });
        return Response.json({ ok: true, echo: body });
      }
    });
    cleanups.push(() => target.stop(true));

    const socksNoAuth = startMockSocks5Server({ resolveHost: () => "127.0.0.1" });
    cleanups.push(() => socksNoAuth.stop());

    const socksAuthed = startMockSocks5Server({
      username: "alice",
      password: "p@ss:word",
      resolveHost: () => "127.0.0.1"
    });
    cleanups.push(() => socksAuthed.stop());

    const bridge = new LocalProxyBridge();
    cleanups.push(() => bridge.stop());

    // 1. No-auth SOCKS5 + remote domain ATYP 0x03
    const optA = resolveBunProxyOption(`socks5://127.0.0.1:${socksNoAuth.port}`, bridge) as {
      url: string;
      headers: Record<string, string>;
    };
    const portAfterA = bridge.port;
    expect(portAfterA).not.toBeNull();

    const bodyA = JSON.stringify({ hello: "socks5" });
    const resA = await sendProxyHttpRequest(
      portAfterA!,
      [
        `POST http://api.example.test:${target.port}/v1/chat HTTP/1.1`,
        `Host: api.example.test:${target.port}`,
        `User-Agent: ${MANDATE_USER_AGENT}`,
        `Proxy-Authorization: ${optA.headers["Proxy-Authorization"]}`,
        `Content-Type: application/json`,
        `Content-Length: ${Buffer.byteLength(bodyA)}`,
        "",
        bodyA
      ].join("\r\n")
    );
    expect(resA.statusLine).toContain("200");
    expect(JSON.parse(resA.body.toString("utf8"))).toEqual({ ok: true, echo: bodyA });
    expect(socksNoAuth.requests).toEqual([{ atyp: 0x03, host: "api.example.test", port: target.port! }]);

    // 2. Authenticated SOCKS5h shares the SAME single loopback bridge port
    const optB = resolveBunProxyOption(`socks5h://alice:p%40ss%3Aword@127.0.0.1:${socksAuthed.port}`, bridge) as {
      url: string;
      headers: Record<string, string>;
    };
    expect(bridge.port).toBe(portAfterA);

    // 3. Registering hundreds of additional distinct targets never invalidates earlier sealed tokens
    for (let i = 0; i < 300; i++) {
      resolveBunProxyOption(`socks5://user${i}:pass${i}@127.0.0.1:${socksNoAuth.port}`, bridge);
    }
    expect(bridge.port).toBe(portAfterA);

    const resB = await sendProxyHttpRequest(
      portAfterA!,
      [
        `GET http://auth.example.test:${target.port}/v1/models HTTP/1.1`,
        `Host: auth.example.test:${target.port}`,
        `User-Agent: ${MANDATE_USER_AGENT}`,
        `Proxy-Authorization: ${optB.headers["Proxy-Authorization"]}`,
        "",
        ""
      ].join("\r\n")
    );
    expect(resB.statusLine).toContain("200");
    expect(socksAuthed.requests).toEqual([
      { atyp: 0x03, host: "auth.example.test", port: target.port!, authedUser: "alice" }
    ]);

    // Proxy-Authorization was stripped before reaching upstream; User-Agent preserved.
    expect(received.every((entry) => entry.ua === MANDATE_USER_AGENT && entry.proxyAuth === null)).toBe(true);
  });

  test("rejects SOCKS5 connections with 407 when upstream RFC 1929 authentication fails", async () => {
    const socksAuthed = startMockSocks5Server({ username: "alice", password: "correct" });
    cleanups.push(() => socksAuthed.stop());
    const bridge = new LocalProxyBridge();
    cleanups.push(() => bridge.stop());

    const badOpt = resolveBunProxyOption(`socks5://alice:wrong@127.0.0.1:${socksAuthed.port}`, bridge) as {
      url: string;
      headers: Record<string, string>;
    };
    const res = await sendProxyHttpRequest(
      bridge.port!,
      [
        "GET http://example.test:80/check HTTP/1.1",
        "Host: example.test",
        `Proxy-Authorization: ${badOpt.headers["Proxy-Authorization"]}`,
        "",
        ""
      ].join("\r\n")
    );
    expect(res.statusLine).toContain("407");
    expect(socksAuthed.requests).toHaveLength(0);
  });

  test("applies backpressure during slow SOCKS5 handshake for large (>1 MiB) plain HTTP uploads", async () => {
    const target = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const bytes = (await req.arrayBuffer()).byteLength;
        return new Response(String(bytes));
      }
    });
    cleanups.push(() => target.stop(true));

    const slowSocks = startMockSocks5Server({ greetingDelayMs: 50 });
    cleanups.push(() => slowSocks.stop());

    const bridge = new LocalProxyBridge();
    cleanups.push(() => bridge.stop());
    const opt = resolveBunProxyOption(`socks5://127.0.0.1:${slowSocks.port}`, bridge) as {
      url: string;
      headers: Record<string, string>;
    };

    const payload = Buffer.alloc(2 * 1024 * 1024, 0x78);
    const header = Buffer.from(
      [
        `POST http://127.0.0.1:${target.port}/upload HTTP/1.1`,
        `Host: 127.0.0.1:${target.port}`,
        `Proxy-Authorization: ${opt.headers["Proxy-Authorization"]}`,
        `Content-Length: ${payload.byteLength}`,
        "",
        ""
      ].join("\r\n"),
      "latin1"
    );
    const res = await sendProxyHttpRequest(bridge.port!, Buffer.concat([header, payload]));
    expect(res.statusLine).toContain("200");
    expect(res.body.toString("utf8")).toBe(String(payload.byteLength));
  });

  test("drains queued bytes cleanly without truncating large responses when upstream closes early", async () => {
    const totalBytes = 4 * 1024 * 1024;
    const payload = Buffer.alloc(totalBytes, 0x61);
    const sender = net.createServer((socket) => {
      // Write full 4 MiB response immediately and close the upstream socket.
      socket.end(payload);
    });
    sender.listen(0, "127.0.0.1");
    sender.unref();
    const senderAddr = sender.address();
    if (!senderAddr || typeof senderAddr === "string") throw new Error("Failed to bind sender");
    cleanups.push(() => sender.close());

    const socks = startMockSocks5Server();
    cleanups.push(() => socks.stop());

    const bridge = new LocalProxyBridge();
    cleanups.push(() => bridge.stop());
    const opt = resolveBunProxyOption(`socks5://127.0.0.1:${socks.port}`, bridge) as {
      url: string;
      headers: Record<string, string>;
    };

    const receivedBytes = await new Promise<number>((resolve, reject) => {
      let headerDone = false;
      let headerBuf = Buffer.alloc(0);
      let count = 0;
      const sock = net.connect({ host: "127.0.0.1", port: bridge.port! }, () => {
        sock.write(
          `CONNECT 127.0.0.1:${senderAddr.port} HTTP/1.1\r\nHost: 127.0.0.1:${senderAddr.port}\r\nProxy-Authorization: ${opt.headers["Proxy-Authorization"]}\r\n\r\n`
        );
      });
      sock.on("data", (raw) => {
        const chunk = typeof raw === "string" ? Buffer.from(raw, "latin1") : raw;
        if (!headerDone) {
          headerBuf = Buffer.concat([headerBuf, chunk]);
          const sep = headerBuf.indexOf("\r\n\r\n");
          if (sep >= 0) {
            headerDone = true;
            count += headerBuf.byteLength - (sep + 4);
            // Throttle reader briefly to trigger client-side backpressure while upstream ends.
            sock.pause();
            setTimeout(() => sock.resume(), 25);
          }
          return;
        }
        count += chunk.byteLength;
      });
      sock.on("end", () => resolve(count));
      sock.on("error", reject);
    });

    expect(receivedBytes).toBe(totalBytes);
  });

  test("tunnels HTTP CONNECT bi-directionally through SOCKS5 and rejects unauthorized callers with 407", async () => {
    const echo = net.createServer((socket) => {
      socket.on("data", (raw) => {
        const buf = typeof raw === "string" ? Buffer.from(raw) : raw;
        socket.write(Buffer.concat([Buffer.from("ECHO:"), buf]));
      });
    });
    echo.listen(0, "127.0.0.1");
    echo.unref();
    const echoAddr = echo.address();
    if (!echoAddr || typeof echoAddr === "string") throw new Error("Failed to bind echo server");
    cleanups.push(() => echo.close());

    const socks = startMockSocks5Server();
    cleanups.push(() => socks.stop());

    const bridge = new LocalProxyBridge();
    cleanups.push(() => bridge.stop());
    const opt = resolveBunProxyOption(`socks5://127.0.0.1:${socks.port}`, bridge) as {
      url: string;
      headers: Record<string, string>;
    };

    const sendRaw = (payload: string, expectPayload?: string) =>
      new Promise<string>((resolve, reject) => {
        let received = "";
        let sentInner = false;
        const sock = net.connect({ host: "127.0.0.1", port: bridge.port! }, () => {
          sock.write(payload);
        });
        sock.on("data", (raw) => {
          received += (typeof raw === "string" ? raw : raw.toString("utf8"));
          if (expectPayload && !sentInner && received.includes("\r\n\r\n")) {
            sentInner = true;
            sock.write(expectPayload);
          } else if (expectPayload && received.includes(`ECHO:${expectPayload}`)) {
            sock.end();
            resolve(received);
          }
        });
        sock.on("end", () => resolve(received));
        sock.on("error", reject);
      });

    // Unauthorized caller gets 407 and never touches SOCKS5.
    const unauth = await sendRaw(`CONNECT 127.0.0.1:${echoAddr.port} HTTP/1.1\r\nHost: 127.0.0.1:${echoAddr.port}\r\n\r\n`);
    expect(unauth.startsWith("HTTP/1.1 407 ")).toBe(true);
    expect(socks.requests).toHaveLength(0);

    // Authorized CONNECT tunnels bytes cleanly through SOCKS5 to echo target.
    const authed = await sendRaw(
      `CONNECT 127.0.0.1:${echoAddr.port} HTTP/1.1\r\nHost: 127.0.0.1:${echoAddr.port}\r\nProxy-Authorization: ${opt.headers["Proxy-Authorization"]}\r\n\r\n`,
      "hello-tunnel"
    );
    expect(authed).toContain("HTTP/1.1 200 Connection Established\r\n\r\n");
    expect(authed).toContain("ECHO:hello-tunnel");
    expect(socks.requests).toEqual([{ atyp: 0x01, host: "127.0.0.1", port: echoAddr.port }]);
  });

  test("destroys upstream socket cleanly when a CONNECT client disconnects while peer stays open", async () => {
    const peerSockets = new Set<net.Socket>();
    const silentPeer = net.createServer((socket) => {
      peerSockets.add(socket);
      socket.on("close", () => peerSockets.delete(socket));
      // Intentionally never closes its own write side after client FIN.
    });
    silentPeer.listen(0, "127.0.0.1");
    silentPeer.unref();
    const peerAddr = silentPeer.address();
    if (!peerAddr || typeof peerAddr === "string") throw new Error("Failed to bind silent peer");
    cleanups.push(() => {
      for (const s of peerSockets) s.destroy();
      silentPeer.close();
    });

    const socks = startMockSocks5Server();
    cleanups.push(() => socks.stop());

    const bridge = new LocalProxyBridge();
    cleanups.push(() => bridge.stop());
    const opt = resolveBunProxyOption(`socks5://127.0.0.1:${socks.port}`, bridge) as {
      url: string;
      headers: Record<string, string>;
    };

    await new Promise<void>((resolve, reject) => {
      let buf = "";
      const client = net.connect({ host: "127.0.0.1", port: bridge.port! }, () => {
        client.write(
          `CONNECT 127.0.0.1:${peerAddr.port} HTTP/1.1\r\nHost: 127.0.0.1:${peerAddr.port}\r\nProxy-Authorization: ${opt.headers["Proxy-Authorization"]}\r\n\r\n`
        );
      });
      client.on("data", (raw) => {
        buf += typeof raw === "string" ? raw : raw.toString("utf8");
        if (buf.includes("\r\n\r\n")) {
          // Clean disconnect without error while upstream stays open.
          client.destroy();
        }
      });
      client.on("close", () => resolve());
      client.on("error", reject);
    });

    const deadline = Date.now() + 1000;
    while (bridge.activeSocketCount > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(bridge.activeSocketCount).toBe(0);
  });

  test("closes paused client sockets cleanly when proxy auth or upstream fails during a large upload", async () => {
    const rejectingSocks = net.createServer((socket) => {
      socket.destroy();
    });
    rejectingSocks.listen(0, "127.0.0.1");
    rejectingSocks.unref();
    const socksAddr = rejectingSocks.address();
    if (!socksAddr || typeof socksAddr === "string") throw new Error("Failed to bind rejecting SOCKS server");
    cleanups.push(() => rejectingSocks.close());

    const bridge = new LocalProxyBridge();
    cleanups.push(() => bridge.stop());
    const opt = resolveBunProxyOption(`socks5://127.0.0.1:${socksAddr.port}`, bridge) as {
      url: string;
      headers: Record<string, string>;
    };

    const bigBody = Buffer.alloc(512 * 1024, 0x61);
    for (const [auth, expectedStatus] of [
      ["Bearer invalid-token", "407"],
      [opt.headers["Proxy-Authorization"]!, "502"]
    ] as const) {
      const header = Buffer.from(
        [
          "POST http://example.test/upload HTTP/1.1",
          "Host: example.test",
          `Proxy-Authorization: ${auth}`,
          `Content-Length: ${bigBody.byteLength}`,
          "",
          ""
        ].join("\r\n"),
        "latin1"
      );
      const res = await sendProxyHttpRequest(bridge.port!, Buffer.concat([header, bigBody]));
      expect(res.statusLine).toContain(expectedStatus);
    }

    const deadline = Date.now() + 1000;
    while (bridge.activeSocketCount > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(bridge.activeSocketCount).toBe(0);
  });
});
