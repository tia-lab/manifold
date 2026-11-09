import type { Database } from './database.ts';

// Bounded message retention: keep the newest `max` **processed** messages, delete only older
// processed ones, oldest first, in bounded batches. Unread mail is never pruned. The cap bounds
// the table (and the file) without touching mailbox semantics: inbox sees unprocessed only.
export const PRUNE_BATCH = 500;
// §3.3(5): unread priority mail is never pruned. Pruning is already "processed only" and the
// retain_messages trigger enforces the same rule inside SQLite; naming the predicate once keeps
// the guarantee visible in the code that deletes rows, so a future widening of the candidate
// set cannot quietly drop an unread interrupt.
export const PRUNEABLE = 'processed_at IS NOT NULL AND NOT (priority = 1 AND processed_at IS NULL)';

export function pruneMessages(database: Database, max: number): number {
  let pruned = 0;
  for (;;) {
    const processed = Number((database.get(
      'SELECT COUNT(*) AS n FROM messages WHERE ' + PRUNEABLE) as { n: number }).n);
    if (processed <= max) return pruned;
    const excess = Math.min(PRUNE_BATCH, processed - max);
    // Receipts FK to messages, so delete the oldest processed receipts first, then their
    // messages, in one transaction per batch. Unread rows are protected by triggers.
    const changed = Number(database.transaction(() => {
      database.run('DELETE FROM operations WHERE message_id IN (SELECT id FROM messages ' +
        'WHERE ' + PRUNEABLE + ' ORDER BY seq ASC LIMIT ?)', excess);
      return Number(database.run(
        'DELETE FROM messages WHERE seq IN (SELECT seq FROM messages WHERE ' + PRUNEABLE + ' ' +
        'ORDER BY seq ASC LIMIT ?)', excess).changes);
    }));
    if (changed === 0) return pruned;
    pruned += changed;
  }
}
