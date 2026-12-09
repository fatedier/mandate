/** How every request Mandate makes names it, whichever library sends it. */
export const MANDATE_USER_AGENT = "mandate/0.1.0";

/** `input` as Headers, with Mandate's user agent in place of any other. */
export function withMandateUserAgent(input: HeadersInit | undefined): Headers {
  const headers = headersFrom(input);
  headers.set("user-agent", MANDATE_USER_AGENT);
  return headers;
}

/** A fetch that sends Mandate's user agent over `base`, or over the global
 *  fetch as it is at each call (a test or a wrapper may replace it). The SDKs
 *  set their own user agent before the call, so it is replaced here. */
export function withMandateUserAgentFetch(base?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    // Headers given to fetch replace a Request's own: start from those.
    const headers = withMandateUserAgent(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    return (base ?? globalThis.fetch)(input, { ...init, headers });
  }) as typeof fetch;
}

function headersFrom(input: HeadersInit | undefined) {
  const headers = new Headers();
  if (!input) return headers;
  if (input instanceof Headers) {
    input.forEach((value, key) => headers.set(key, value));
    return headers;
  }
  if (Array.isArray(input)) {
    for (const [key, value] of input) {
      headers.set(key, value);
    }
    return headers;
  }
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) headers.set(key, value);
  }
  return headers;
}
