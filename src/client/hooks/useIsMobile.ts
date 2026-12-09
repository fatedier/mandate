import { useMediaQuery } from "./useMediaQuery";

/** Mobile viewport media query. Aligned with Tailwind's default `md:` boundary
 *  (md: applies at min-width 768px), so "mobile" in JS and "mobile" in CSS
 *  agree on the same threshold. */
export const MOBILE_MEDIA_QUERY = "(max-width: 767px)";

export function useIsMobile(): boolean {
  return useMediaQuery(MOBILE_MEDIA_QUERY);
}
