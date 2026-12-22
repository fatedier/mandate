import type { CindyAuthRealm } from "../../../shared/settings.js";

export interface CindyRealmEndpoints {
  realm: CindyAuthRealm;
  authApiBaseUrl: string;
  modelAccessApiBaseUrl: string;
  authDesktopCallbackUrl: string;
}

export const CINDY_REALM_ENDPOINTS: Record<CindyAuthRealm, CindyRealmEndpoints> = {
  cn: {
    realm: "cn",
    authApiBaseUrl: "https://auth.cindy.com.cn",
    modelAccessApiBaseUrl: "https://model-access.cindy.com.cn",
    authDesktopCallbackUrl: "https://auth.cindy.com.cn/api/auth/desktop/callback"
  },
  global: {
    realm: "global",
    authApiBaseUrl: "https://auth.cindy.app",
    modelAccessApiBaseUrl: "https://model-access.cindy.app",
    authDesktopCallbackUrl: "https://auth.cindy.app/api/auth/desktop/callback"
  }
};

export function isCindyAuthRealm(value: unknown): value is CindyAuthRealm {
  return value === "cn" || value === "global";
}

export function cindyEndpointsForRealm(realm: CindyAuthRealm): CindyRealmEndpoints {
  return CINDY_REALM_ENDPOINTS[realm];
}

export function normalizeGatewayBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
}
