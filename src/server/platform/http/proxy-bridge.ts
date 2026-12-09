import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import * as net from "node:net";
import {
  PROVIDER_PROXY_DIRECT,
  isValidProviderProxy,
  normalizeProviderProxy
} from "../../../shared/settings.js";

export type ResolvedBunProxyOption =
  | false
  | string
  | {
      url: string;
      headers: Record<string, string>;
    };

export interface Socks5BridgeTarget {
  host: string;
  port: number;
  username?: string;
  password?: string;
}

const MAX_HEADER_BYTES = 64 * 1024;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const ERROR_CLOSE_GRACE_MS = 500;
const HEADER_SEPARATOR = Buffer.from("\r\n\r\n");
const SEALED_IV_BYTES = 12;
const SEALED_TAG_BYTES = 16;

function stripIpv6Brackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function sealTarget(key: Buffer, target: Socks5BridgeTarget): string {
  const iv = randomBytes(SEALED_IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(target), "utf8"),
    cipher.final()
  ]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64url");
}

function unsealTarget(key: Buffer, token: string): Socks5BridgeTarget | null {
  try {
    const raw = Buffer.from(token, "base64url");
    if (raw.byteLength <= SEALED_IV_BYTES + SEALED_TAG_BYTES) return null;
    const iv = raw.subarray(0, SEALED_IV_BYTES);
    const tag = raw.subarray(SEALED_IV_BYTES, SEALED_IV_BYTES + SEALED_TAG_BYTES);
    const ciphertext = raw.subarray(SEALED_IV_BYTES + SEALED_TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const json = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(json) as Partial<Socks5BridgeTarget>;
    if (
      !parsed
      || typeof parsed.host !== "string"
      || !parsed.host
      || typeof parsed.port !== "number"
      || !Number.isInteger(parsed.port)
      || parsed.port < 1
      || parsed.port > 65535
    ) {
      return null;
    }
    return {
      host: parsed.host,
      port: parsed.port,
      ...(typeof parsed.username === "string" ? { username: parsed.username } : {}),
      ...(typeof parsed.password === "string" ? { password: parsed.password } : {})
    };
  } catch {
    return null;
  }
}

function parseConnectAuthority(authority: string): { host: string; port: number } | null {
  const trimmed = authority.trim();
  if (!trimmed) return null;
  let host: string;
  let portText: string;
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close <= 1 || trimmed[close + 1] !== ":") return null;
    host = trimmed.slice(1, close);
    portText = trimmed.slice(close + 2);
  } else {
    const colon = trimmed.lastIndexOf(":");
    if (colon <= 0) return null;
    host = trimmed.slice(0, colon);
    portText = trimmed.slice(colon + 1);
  }
  if (!host || !/^\d+$/.test(portText)) return null;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

function parseIpv4Bytes(addr: string): Buffer | null {
  const parts = addr.split(".");
  if (parts.length !== 4) return null;
  const out = Buffer.allocUnsafe(4);
  for (let i = 0; i < 4; i++) {
    const num = Number(parts[i]);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    out[i] = num;
  }
  return out;
}

function parseIpv6Bytes(addr: string): Buffer | null {
  let input = addr;
  const zoneIdx = input.indexOf("%");
  if (zoneIdx >= 0) input = input.slice(0, zoneIdx);

  const lastColon = input.lastIndexOf(":");
  if (lastColon >= 0 && input.slice(lastColon + 1).includes(".")) {
    const ipv4 = parseIpv4Bytes(input.slice(lastColon + 1));
    if (!ipv4) return null;
    const hi = ((ipv4[0]! << 8) | ipv4[1]!).toString(16);
    const lo = ((ipv4[2]! << 8) | ipv4[3]!).toString(16);
    input = `${input.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = input.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;

  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const out = Buffer.allocUnsafe(16);
  for (let i = 0; i < 8; i++) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(groups[i]!)) return null;
    out.writeUInt16BE(parseInt(groups[i]!, 16), i * 2);
  }
  return out;
}

function buildSocks5ConnectPacket(destHost: string, destPort: number): Buffer {
  const ipKind = net.isIP(destHost);
  let addrPart: Buffer;
  let atyp: number;
  if (ipKind === 4) {
    const bytes = parseIpv4Bytes(destHost);
    if (!bytes) throw new Error("Invalid IPv4 target address");
    atyp = 0x01;
    addrPart = bytes;
  } else if (ipKind === 6) {
    const bytes = parseIpv6Bytes(destHost);
    if (!bytes) throw new Error("Invalid IPv6 target address");
    atyp = 0x04;
    addrPart = bytes;
  } else {
    const hostBytes = Buffer.from(destHost, "utf8");
    if (hostBytes.byteLength === 0 || hostBytes.byteLength > 255) {
      throw new Error("Target hostname is invalid for SOCKS5");
    }
    atyp = 0x03;
    addrPart = Buffer.concat([Buffer.from([hostBytes.byteLength]), hostBytes]);
  }
  const packet = Buffer.allocUnsafe(4 + addrPart.byteLength + 2);
  packet[0] = 0x05; // VER
  packet[1] = 0x01; // CMD = CONNECT
  packet[2] = 0x00; // RSV
  packet[3] = atyp;
  addrPart.copy(packet, 4);
  packet.writeUInt16BE(destPort, 4 + addrPart.byteLength);
  return packet;
}

function socks5ReplyReason(code: number): string {
  switch (code) {
    case 0x01:
      return "general SOCKS server failure";
    case 0x02:
      return "connection not allowed by ruleset";
    case 0x03:
      return "network unreachable";
    case 0x04:
      return "host unreachable";
    case 0x05:
      return "connection refused";
    case 0x06:
      return "TTL expired";
    case 0x07:
      return "command not supported";
    case 0x08:
      return "address type not supported";
    default:
      return `reply code 0x${code.toString(16)}`;
  }
}

/**
 * Single-port loopback HTTP proxy (`127.0.0.1:0`) bridging Bun's native HTTP
 * proxy protocol (`CONNECT` and absolute-URI HTTP requests) to upstream SOCKS5
 * servers (RFC 1928 / RFC 1929).
 *
 * Uses `node:net` so client reads are paused during SOCKS negotiation (true
 * TCP backpressure for arbitrarily large uploads) and `pipe()` drains queued
 * response bytes cleanly before closing the socket.
 *
 * Every route is authenticated by an ephemeral per-process AES-256-GCM sealed
 * Bearer token in `Proxy-Authorization`, so unlimited distinct SOCKS5 targets
 * share one loopback port with zero memory growth and zero route eviction.
 */
export class LocalProxyBridge {
  private server: net.Server | null = null;
  private boundPort: number | null = null;
  private readonly sealKey = randomBytes(32);
  private readonly activeSockets = new Set<net.Socket>();
  private readonly handshakeTimeoutMs: number;

  constructor(opts: { handshakeTimeoutMs?: number } = {}) {
    this.handshakeTimeoutMs = opts.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  }

  get port(): number | null {
    return this.boundPort;
  }

  get activeSocketCount(): number {
    return this.activeSockets.size;
  }

  /** Lazily binds the single loopback listener and returns a Bun `proxy` option
   *  with a sealed token authorized for `target`. */
  registerTarget(target: Socks5BridgeTarget): { url: string; headers: Record<string, string> } {
    const port = this.ensureStarted();
    const token = sealTarget(this.sealKey, target);
    return {
      url: `http://127.0.0.1:${port}`,
      headers: { "Proxy-Authorization": `Bearer ${token}` }
    };
  }

  /** Stops the loopback listener and destroys any active connections. */
  stop(): void {
    for (const socket of [...this.activeSockets]) {
      socket.destroy();
    }
    this.activeSockets.clear();
    if (this.server) {
      this.server.close();
      this.server = null;
    }
    this.boundPort = null;
  }

  private ensureStarted(): number {
    if (this.server && this.boundPort !== null) return this.boundPort;
    const server = net.createServer((client) => {
      this.handleClient(client);
    });
    server.listen(0, "127.0.0.1");
    server.unref();
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("Failed to bind loopback proxy bridge.");
    }
    this.server = server;
    this.boundPort = addr.port;
    return addr.port;
  }

  private handleClient(client: net.Socket): void {
    this.activeSockets.add(client);
    let upstream: net.Socket | null = null;
    let tunneled = false;
    let finished = false;
    let headerBuf: Buffer = Buffer.alloc(0);

    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    let closeGraceTimer: ReturnType<typeof setTimeout> | null = null;
    const clearCloseGraceTimer = () => {
      if (closeGraceTimer) {
        clearTimeout(closeGraceTimer);
        closeGraceTimer = null;
      }
    };

    const failBeforeTunnel = (status: number, reason: string) => {
      if (finished || tunneled) return;
      finished = true;
      clearTimer();
      client.removeListener("data", onHeaderData);
      if (upstream) {
        upstream.destroy();
        upstream = null;
      }
      if (!client.destroyed) {
        // Drain any paused unread request body while sending the error response
        // so the client reads 407/502 cleanly without ECONNRESET, then force-close
        // after a short grace window if the peer never closes its half.
        client.resume();
        client.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        closeGraceTimer = setTimeout(() => {
          closeGraceTimer = null;
          if (!client.destroyed) client.destroy();
        }, ERROR_CLOSE_GRACE_MS);
        closeGraceTimer.unref();
      }
    };

    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      failBeforeTunnel(504, "Gateway Timeout");
    }, this.handshakeTimeoutMs);

    client.on("error", () => {
      clearTimer();
      clearCloseGraceTimer();
      finished = true;
      upstream?.destroy();
      client.destroy();
    });

    client.on("close", () => {
      this.activeSockets.delete(client);
      clearTimer();
      clearCloseGraceTimer();
      finished = true;
      // Downstream client is fully closed and cannot receive more data; tear
      // down upstream so a silent SOCKS peer cannot leak sockets.
      if (upstream && !upstream.destroyed) {
        upstream.destroy();
      }
    });

    const onHeaderData = (raw: Buffer | string) => {
      if (finished || tunneled) return;
      const chunk = typeof raw === "string" ? Buffer.from(raw, "latin1") : raw;
      if (headerBuf.byteLength + chunk.byteLength > MAX_HEADER_BYTES) {
        const candidate = Buffer.concat([headerBuf, chunk]);
        const sep = candidate.indexOf(HEADER_SEPARATOR);
        if (sep < 0 || sep > MAX_HEADER_BYTES) {
          failBeforeTunnel(431, "Request Header Fields Too Large");
          return;
        }
        headerBuf = candidate;
      } else {
        headerBuf = headerBuf.byteLength === 0 ? chunk : Buffer.concat([headerBuf, chunk]);
      }

      const sep = headerBuf.indexOf(HEADER_SEPARATOR);
      if (sep < 0) return;

      // Pause immediately so TCP backpressure holds request body bytes until
      // SOCKS5 negotiation completes instead of buffering arbitrarily in RAM.
      client.pause();
      client.removeListener("data", onHeaderData);

      const headerText = headerBuf.subarray(0, sep).toString("latin1");
      const remainder = headerBuf.subarray(sep + HEADER_SEPARATOR.byteLength);
      headerBuf = Buffer.alloc(0);

      const lines = headerText.split("\r\n");
      const requestLine = lines[0] ?? "";
      const parts = requestLine.split(" ");
      if (parts.length < 3) {
        failBeforeTunnel(400, "Bad Request");
        return;
      }
      const method = parts[0]!.toUpperCase();
      const requestTarget = parts[1]!;

      let authHeader = "";
      const rawHeaderLines = lines.slice(1);
      for (const line of rawHeaderLines) {
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        if (line.slice(0, colon).trim().toLowerCase() === "proxy-authorization") {
          authHeader = line.slice(colon + 1).trim();
          break;
        }
      }

      const bearerMatch = /^Bearer\s+(\S+)$/i.exec(authHeader);
      const routeToken = bearerMatch?.[1] ?? "";
      const target = routeToken ? unsealTarget(this.sealKey, routeToken) : null;
      if (!target) {
        failBeforeTunnel(407, "Proxy Authentication Required");
        return;
      }

      if (method === "CONNECT") {
        const dest = parseConnectAuthority(requestTarget);
        if (!dest) {
          failBeforeTunnel(400, "Bad Request");
          return;
        }
        dialSocks5(target, dest.host, dest.port, (sock, leftover) => {
          tunneled = true;
          clearTimer();
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (remainder.byteLength > 0) sock.write(remainder);
          if (leftover.byteLength > 0) client.write(leftover);
          client.pipe(sock);
          sock.pipe(client);
          client.resume();
        });
        return;
      }

      // Plain HTTP request forwarding (e.g. POST http://host:port/path HTTP/1.1)
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(requestTarget);
      } catch {
        failBeforeTunnel(400, "Bad Request");
        return;
      }
      if (parsedUrl.protocol !== "http:" || !parsedUrl.hostname) {
        failBeforeTunnel(400, "Bad Request");
        return;
      }
      const destHost = stripIpv6Brackets(parsedUrl.hostname);
      const destPort = parsedUrl.port ? Number(parsedUrl.port) : 80;
      if (!Number.isInteger(destPort) || destPort < 1 || destPort > 65535) {
        failBeforeTunnel(400, "Bad Request");
        return;
      }
      const originTarget = `${parsedUrl.pathname || "/"}${parsedUrl.search}`;
      const forwardedHeaders: string[] = [`${method} ${originTarget} HTTP/1.1`];
      let hasHostHeader = false;
      for (const line of rawHeaderLines) {
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        const nameLower = line.slice(0, colon).trim().toLowerCase();
        if (
          nameLower === "proxy-authorization"
          || nameLower === "proxy-connection"
          || nameLower === "connection"
        ) {
          continue;
        }
        if (nameLower === "host") hasHostHeader = true;
        forwardedHeaders.push(line);
      }
      if (!hasHostHeader) {
        forwardedHeaders.push(`Host: ${parsedUrl.host}`);
      }
      forwardedHeaders.push("Connection: close", "", "");
      const headerPayload = Buffer.from(forwardedHeaders.join("\r\n"), "latin1");

      dialSocks5(target, destHost, destPort, (sock, leftover) => {
        tunneled = true;
        clearTimer();
        sock.write(headerPayload);
        if (remainder.byteLength > 0) sock.write(remainder);
        if (leftover.byteLength > 0) client.write(leftover);
        client.pipe(sock);
        sock.pipe(client);
        client.resume();
      });
    };

    const dialSocks5 = (
      target: Socks5BridgeTarget,
      destHost: string,
      destPort: number,
      onReady: (sock: net.Socket, leftover: Buffer) => void
    ) => {
      let connectPacket: Buffer;
      try {
        connectPacket = buildSocks5ConnectPacket(destHost, destPort);
      } catch {
        failBeforeTunnel(400, "Bad Request");
        return;
      }

      const sock = net.connect({ host: target.host, port: target.port });
      upstream = sock;
      this.activeSockets.add(sock);

      let stage: "greeting" | "auth" | "connect" = "greeting";
      let socksBuf: Buffer = Buffer.alloc(0);

      sock.on("connect", () => {
        if (finished || client.destroyed) {
          sock.destroy();
          return;
        }
        const hasCreds = target.username !== undefined || target.password !== undefined;
        sock.write(hasCreds ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
      });

      const onSocksData = (raw: Buffer | string) => {
        if (finished || tunneled) return;
        const chunk = typeof raw === "string" ? Buffer.from(raw, "latin1") : raw;
        socksBuf = socksBuf.byteLength === 0 ? chunk : Buffer.concat([socksBuf, chunk]);

        while (!finished && !tunneled) {
          if (stage === "greeting") {
            if (socksBuf.byteLength < 2) return;
            const ver = socksBuf[0]!;
            const method = socksBuf[1]!;
            socksBuf = socksBuf.subarray(2);
            if (ver !== 0x05) {
              failBeforeTunnel(502, "Bad Gateway");
              return;
            }
            if (method === 0x00) {
              stage = "connect";
              sock.write(connectPacket);
              continue;
            }
            if (method === 0x02) {
              const userBytes = Buffer.from(target.username ?? "", "utf8");
              const passBytes = Buffer.from(target.password ?? "", "utf8");
              if (userBytes.byteLength > 255 || passBytes.byteLength > 255) {
                failBeforeTunnel(502, "Bad Gateway");
                return;
              }
              const authPacket = Buffer.allocUnsafe(3 + userBytes.byteLength + passBytes.byteLength);
              authPacket[0] = 0x01;
              authPacket[1] = userBytes.byteLength;
              userBytes.copy(authPacket, 2);
              authPacket[2 + userBytes.byteLength] = passBytes.byteLength;
              passBytes.copy(authPacket, 3 + userBytes.byteLength);
              stage = "auth";
              sock.write(authPacket);
              continue;
            }
            failBeforeTunnel(502, "Bad Gateway");
            return;
          }

          if (stage === "auth") {
            if (socksBuf.byteLength < 2) return;
            const ver = socksBuf[0]!;
            const status = socksBuf[1]!;
            socksBuf = socksBuf.subarray(2);
            if (ver !== 0x01 || status !== 0x00) {
              failBeforeTunnel(407, "Proxy Authentication Required");
              return;
            }
            stage = "connect";
            sock.write(connectPacket);
            continue;
          }

          if (stage === "connect") {
            if (socksBuf.byteLength < 4) return;
            const ver = socksBuf[0]!;
            const rep = socksBuf[1]!;
            const atyp = socksBuf[3]!;
            if (ver !== 0x05) {
              failBeforeTunnel(502, "Bad Gateway");
              return;
            }
            if (rep !== 0x00) {
              failBeforeTunnel(502, `Bad Gateway (${socks5ReplyReason(rep)})`);
              return;
            }
            let replyLength: number;
            if (atyp === 0x01) {
              replyLength = 4 + 4 + 2;
            } else if (atyp === 0x04) {
              replyLength = 4 + 16 + 2;
            } else if (atyp === 0x03) {
              if (socksBuf.byteLength < 5) return;
              replyLength = 4 + 1 + socksBuf[4]! + 2;
            } else {
              failBeforeTunnel(502, "Bad Gateway");
              return;
            }
            if (socksBuf.byteLength < replyLength) return;
            const leftover = socksBuf.subarray(replyLength);
            socksBuf = Buffer.alloc(0);
            sock.removeListener("data", onSocksData);
            onReady(sock, leftover);
            return;
          }
        }
      };

      sock.on("data", onSocksData);

      sock.on("error", () => {
        if (!tunneled) {
          failBeforeTunnel(502, "Bad Gateway");
        } else {
          client.destroy();
        }
      });

      sock.on("close", (hadError) => {
        this.activeSockets.delete(sock);
        if (!tunneled) {
          failBeforeTunnel(502, "Bad Gateway");
        } else if (hadError) {
          client.destroy();
        }
        // On normal close after tunneled EOF, `sock.pipe(client)` has already
        // called `client.end()`, allowing queued response bytes to drain fully.
      });
    };

    client.on("data", onHeaderData);
  }
}

let sharedBridge: LocalProxyBridge | null = null;

/** Returns the single process-wide loopback HTTP->SOCKS5 proxy bridge. */
export function getSharedProxyBridge(): LocalProxyBridge {
  if (!sharedBridge) {
    sharedBridge = new LocalProxyBridge();
  }
  return sharedBridge;
}

/** Stops and clears the shared loopback proxy bridge (used on shutdown/tests). */
export function stopSharedProxyBridge(): void {
  if (sharedBridge) {
    sharedBridge.stop();
    sharedBridge = null;
  }
}

/**
 * Resolves a provider's configured `proxy` string into a Bun `fetch` /
 * `WebSocket` `proxy` option:
 * - `""` / omitted -> `undefined` (inherit host/process env)
 * - `"direct"` -> `false` (Bun native bypass of host/process proxy env vars)
 * - `"http://..."` / `"https://..."` -> native Bun proxy URL string
 * - `"socks5://..."` / `"socks5h://..."` -> loopback bridge `{ url, headers }`
 */
export function resolveBunProxyOption(
  proxy: string | undefined,
  bridge?: LocalProxyBridge
): ResolvedBunProxyOption | undefined {
  const normalized = normalizeProviderProxy(proxy);
  if (!normalized) return undefined;
  if (!isValidProviderProxy(normalized)) {
    throw new Error("Invalid provider proxy configuration.");
  }
  if (normalized === PROVIDER_PROXY_DIRECT) {
    return false;
  }
  const parsed = new URL(normalized);
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    return normalized;
  }
  const host = stripIpv6Brackets(parsed.hostname);
  const port = parsed.port ? Number(parsed.port) : 1080;
  const hasAuth = Boolean(parsed.username || parsed.password);
  const target: Socks5BridgeTarget = {
    host,
    port,
    ...(hasAuth
      ? {
          username: decodeURIComponent(parsed.username),
          password: decodeURIComponent(parsed.password)
        }
      : {})
  };
  return (bridge ?? getSharedProxyBridge()).registerTarget(target);
}
