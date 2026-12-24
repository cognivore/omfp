/** DMN-1741, TST-003. Enumerate small independent operations without random timing.
 * The index and the operation names together identify a replayable schedule. */
export function* orders<T extends string>(events: readonly T[]): Generator<readonly T[]> {
  if (!events.length) {
    yield [];
    return;
  }
  for (const [i, head] of events.entries()) {
    const remaining = events.filter((_, n) => n !== i);
    for (const tail of orders(remaining)) yield [head, ...tail];
  }
}
