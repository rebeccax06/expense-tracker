import type { Plaid } from "plaid";

/** Collect a complete update before advancing the stored cursor. Restart
 * pagination from its original cursor when Plaid invalidates a page sequence. */
export async function collectPlaidUpdate(
  cursor: string | null,
  fetchPage: (cursor: string | null) => Promise<Plaid.TransactionsSyncResponse>,
) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let nextCursor = cursor;
    const upserts = new Map<string, Plaid.Transaction>();
    const removed = new Set<string>();
    try {
      for (let page = 0; page < 100; page++) {
        const data = await fetchPage(nextCursor);
        for (const transaction of [...data.added, ...data.modified]) {
          removed.delete(transaction.transaction_id);
          upserts.set(transaction.transaction_id, transaction);
        }
        for (const transaction of data.removed) {
          upserts.delete(transaction.transaction_id);
          removed.add(transaction.transaction_id);
        }
        nextCursor = data.next_cursor;
        if (!data.has_more) {
          return { upserts: [...upserts.values()], removed: [...removed], nextCursor };
        }
      }
      throw new Error("Too many Plaid sync pages; cursor was not advanced");
    } catch (error) {
      const code = (error as { body?: { error_code?: string } })?.body?.error_code;
      if (code !== "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" || attempt === 2) throw error;
    }
  }
  throw new Error("Plaid pagination could not complete");
}
