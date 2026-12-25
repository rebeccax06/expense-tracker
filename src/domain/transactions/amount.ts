import type { NormalizedTxnType } from "@/lib/supabase/database.types";

/** A transaction's amount is independent of its contribution to spending. */
export function transactionAmount(row: {
  normalized_spending_amount: number;
  resolved_type: NormalizedTxnType;
  amount_override?: number | null;
  display_amount?: number | null;
}): number {
  if (row.display_amount != null) return Number(row.display_amount);
  const amount = Number(row.amount_override ?? row.normalized_spending_amount);
  switch (row.resolved_type) {
    case "income":
    case "refund":
      return -Math.abs(amount);
    case "expense":
    case "transfer":
      return Math.abs(amount);
    default:
      return amount;
  }
}
