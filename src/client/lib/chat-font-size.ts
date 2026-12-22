/** Allowed conversation font sizes (in CSS px) and default matching Mandate's
 *  14px body text ramp (`--text-sm`). */
export const CHAT_FONT_SIZES = [12, 13, 14, 15, 16, 17, 18, 20] as const;
export type ChatFontSize = (typeof CHAT_FONT_SIZES)[number];
export const CHAT_FONT_SIZE_DEFAULT: ChatFontSize = 14;

/** Returns `value` if it is a supported chat font size, snapping numeric
 *  in-between values to the closest step and falling back to 14px otherwise. */
export function sanitizeChatFontSize(value: unknown): ChatFontSize {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return CHAT_FONT_SIZE_DEFAULT;
  }
  let best: ChatFontSize = CHAT_FONT_SIZE_DEFAULT;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const step of CHAT_FONT_SIZES) {
    const diff = Math.abs(step - value);
    if (diff < bestDiff) {
      best = step;
      bestDiff = diff;
    }
  }
  return best;
}

/** Label for the Appearance dropdown (e.g. `"14 px (Default)"`, `"16 px"`). */
export function formatChatFontSize(size: ChatFontSize): string {
  return size === CHAT_FONT_SIZE_DEFAULT ? `${size} px (Default)` : `${size} px`;
}

/** Keeps fenced code blocks 1px smaller than body prose (matching 14px prose /
 *  13px mono code at default) with an 11px floor. */
export function chatCodeFontSize(size: ChatFontSize): number {
  return Math.max(11, size - 1);
}

/** Stamps conversation typography variables onto `:root` so only elements
 *  marked with `data-chat-prose` scale while app chrome stays compact. */
export function applyChatFontSize(size: ChatFontSize, doc: Document = document): void {
  const sanitized = sanitizeChatFontSize(size);
  doc.documentElement.style.setProperty("--chat-font-size", `${sanitized}px`);
  doc.documentElement.style.setProperty("--chat-code-size", `${chatCodeFontSize(sanitized)}px`);
}
