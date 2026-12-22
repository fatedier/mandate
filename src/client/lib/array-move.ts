/** Returns a shallow copy of `items` with the element at `from` moved to `to`
 *  (matching `@dnd-kit/sortable`'s `arrayMove` without pulling `@dnd-kit` into
 *  non-drag modules). */
export function arrayMove<T>(items: readonly T[], from: number, to: number): T[] {
  const next = items.slice();
  const target = to < 0 ? next.length + to : to;
  next.splice(target, 0, ...next.splice(from, 1));
  return next;
}
