import { withMandateUserAgentFetch } from "./user-agent.js";

export interface HttpClient {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

const send = withMandateUserAgentFetch();

export const globalHttpClient: HttpClient = {
  fetch(input, init) {
    return send(input, init);
  }
};
