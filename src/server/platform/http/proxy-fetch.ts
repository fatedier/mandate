import { globalHttpClient, type HttpClient } from "./http-client.js";
import { withMandateUserAgentFetch } from "./user-agent.js";
import type { ResolvedBunProxyOption } from "./proxy-bridge.js";

/**
 * Wraps `base` (or late-bound `globalThis.fetch`) with Mandate's User-Agent
 * and an optional resolved Bun `proxy` option (`false` for direct, native
 * HTTP/HTTPS URL, or loopback bridge `{ url, headers }`).
 */
export function createProxyFetch(
  proxy?: ResolvedBunProxyOption,
  base?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
): typeof fetch {
  const uaFetch = withMandateUserAgentFetch(base);
  if (proxy === undefined) return uaFetch;
  return ((input: RequestInfo | URL, init?: RequestInit) =>
    uaFetch(input, { ...init, proxy } as RequestInit)
  ) as typeof fetch;
}

/**
 * Wraps an `HttpClient` with an optional resolved Bun `proxy` option.
 * Returns `base ?? globalHttpClient` directly when no proxy override is active.
 */
export function createProxyHttpClient(
  proxy?: ResolvedBunProxyOption,
  base?: HttpClient
): HttpClient {
  const target = base ?? globalHttpClient;
  if (proxy === undefined) return target;
  return {
    fetch(input, init) {
      return target.fetch(input, { ...init, proxy } as RequestInit);
    }
  };
}
