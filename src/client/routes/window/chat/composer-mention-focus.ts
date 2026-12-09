/** Why a Mention dropdown must not return focus to its trigger. */
export function preventMentionTriggerFocus(chosen: { current: boolean }, event: { preventDefault(): void }): void {
  if (!chosen.current) return;
  chosen.current = false;
  event.preventDefault();
}
