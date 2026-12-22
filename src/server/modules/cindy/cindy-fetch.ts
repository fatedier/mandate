import { resolveDataDir } from "../../platform/fs/data-dir.js";
import { globalHttpClient, type HttpClient } from "../../platform/http/http-client.js";
import { withMandateUserAgent } from "../../platform/http/user-agent.js";
import {
  CINDY_AUTH_MESSAGES,
  ensureCindyByokCredentials,
  ensureCindyGatewayCredentials,
  getCindyAuthProfile,
  isCindyAutoGroupModelId,
  isCindyByokModelId,
  sameCindySignIn,
  type CindyAuthProfile,
  type CindyAuthStoreSource
} from "./cindy-auth-store.js";

export const CINDY_PLACEHOLDER_ORIGIN = "https://cindy-gateway.invalid";
export const CINDY_PLACEHOLDER_API_KEY = "mandate-cindy-auth";

function abortErrorOf(signal: AbortSignal): unknown {
  return signal.reason !== undefined ? signal.reason : new DOMException("The operation was aborted.", "AbortError");
}

/** Races a shared credential wait against a caller's AbortSignal without
 *  cancelling the underlying shared refresh for other callers. */
function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortErrorOf(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortErrorOf(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

/** Builds a fetch function that injects live Cindy gateway URL + API key on
 *  each request (routing synced BYOK models through BYOK credentials) and
 *  resyncs gateway credentials once on 401/403 rejection. */
export function createCindyGatewayFetch(cfg: {
  providerName: string;
  /** Target model ID for this client; routes Cindy BYOK models through BYOK
   *  credentials instead of the platform key. */
  modelId?: string;
  baseFetch?: HttpClient["fetch"];
  authStore?: CindyAuthStoreSource;
  /** Whether the underlying SDK uses `x-goog-api-key` (Google) vs Bearer auth. */
  googleKeyHeader?: boolean;
}): typeof fetch {
  const source = cfg.authStore ?? resolveDataDir();
  const underlyingFetch = cfg.baseFetch ?? globalHttpClient.fetch;
  const httpClient: HttpClient = { fetch: underlyingFetch };
  const targetModelId = cfg.modelId?.trim() || undefined;

  const resolveCredentials = async (
    signal: AbortSignal | undefined,
    rejectedApiKey?: string,
    expectedSignIn?: Pick<CindyAuthProfile, "realm" | "deviceId" | "membership" | "sessionId">
  ): Promise<{ endpoint: string; apiKey: string; profile: CindyAuthProfile }> => {
    if (!targetModelId) {
      return await waitWithSignal(
        ensureCindyGatewayCredentials(cfg.providerName, source, { httpClient, rejectedApiKey }),
        signal
      );
    }
    if (isCindyAutoGroupModelId(targetModelId)) {
      throw new Error(`Cindy auto-group model "${targetModelId}" is not supported.`);
    }

    const currentProfile = getCindyAuthProfile(cfg.providerName, source);
    if (!currentProfile) {
      return await waitWithSignal(
        ensureCindyGatewayCredentials(cfg.providerName, source, { httpClient, rejectedApiKey }),
        signal
      );
    }
    if (expectedSignIn && !sameCindySignIn(currentProfile, expectedSignIn)) {
      throw new Error(CINDY_AUTH_MESSAGES.changedDuringRefresh);
    }

    const byokProviderId = currentProfile.byokModelProviders?.[targetModelId];
    if (byokProviderId) {
      return await waitWithSignal(
        ensureCindyByokCredentials(cfg.providerName, byokProviderId, source, { httpClient, rejectedApiKey }),
        signal
      );
    }
    if (isCindyByokModelId(targetModelId)) {
      if (currentProfile.membership.kind !== "org") {
        throw new Error("Cindy BYOK models require an enterprise organization account.");
      }
      throw new Error(
        `Cindy BYOK model "${targetModelId}" is not synced for this account. Refresh Cindy models in Settings.`
      );
    }

    return await waitWithSignal(
      ensureCindyGatewayCredentials(cfg.providerName, source, { httpClient, rejectedApiKey }),
      signal
    );
  };

  const rewriteUrl = (input: RequestInfo | URL, gatewayEndpoint: string): string => {
    const raw = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    if (raw.startsWith(CINDY_PLACEHOLDER_ORIGIN)) {
      return `${gatewayEndpoint}${raw.slice(CINDY_PLACEHOLDER_ORIGIN.length)}`;
    }
    return raw;
  };

  const buildHeaders = (initHeaders: HeadersInit | undefined, apiKey: string): Headers => {
    const headers = withMandateUserAgent(initHeaders);
    if (cfg.googleKeyHeader) {
      headers.set("x-goog-api-key", apiKey);
      headers.set("authorization", `Bearer ${apiKey}`);
    } else {
      headers.delete("x-api-key");
      headers.set("authorization", `Bearer ${apiKey}`);
    }
    return headers;
  };

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const isRequest = input instanceof Request;
    const signal = init?.signal ?? (isRequest ? input.signal : undefined);
    signal?.throwIfAborted();
    const method = init?.method ?? (isRequest ? input.method : undefined);
    const baseHeaders = init?.headers ?? (isRequest ? input.headers : undefined);
    // Buffer a Request's body stream once up front so rewriting the URL into a
    // plain string never drops method/body (e.g. @openrouter/sdk passes a
    // Request instance) and a 401/403 credential resync can safely replay it.
    let requestBody: BodyInit | null | undefined = init?.body;
    if (isRequest && requestBody === undefined && method !== "GET" && method !== "HEAD" && input.body !== null) {
      requestBody = await input.clone().arrayBuffer();
    }

    const creds = await resolveCredentials(signal);

    const send = (endpoint: string, apiKey: string) => {
      signal?.throwIfAborted();
      const url = rewriteUrl(input, endpoint);
      const headers = buildHeaders(baseHeaders, apiKey);
      if (isRequest) {
        return underlyingFetch(url, {
          ...init,
          ...(method ? { method } : {}),
          headers,
          ...(signal ? { signal } : {}),
          ...(requestBody !== undefined ? { body: requestBody } : {})
        });
      }
      return underlyingFetch(url, { ...init, headers });
    };

    const res = await send(creds.endpoint, creds.apiKey);
    if (res.status === 401 || res.status === 403) {
      let nextCreds: Awaited<ReturnType<typeof resolveCredentials>>;
      try {
        nextCreds = await resolveCredentials(signal, creds.apiKey, creds.profile);
      } catch (err) {
        if (signal?.aborted) throw err;
        // Return the original 401/403 response if credential resync fails.
        return res;
      }
      if (!sameCindySignIn(creds.profile, nextCreds.profile)) {
        // Never replay an in-flight request from account A under account B.
        return res;
      }
      await res.body?.cancel().catch(() => {});
      return await send(nextCreds.endpoint, nextCreds.apiKey);
    }
    return res;
  }) as typeof fetch;
}
