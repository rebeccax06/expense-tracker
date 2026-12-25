import type { Plaid } from "plaid";
import type { AccountType, Database, NormalizedTxnType } from "@/lib/supabase/database.types";

export function plaidAccountType(account: Pick<Plaid.AccountBase, "type" | "subtype">): AccountType | null {
  if (account.type === "credit" && account.subtype === "credit card") return "credit_card";
  if (account.type !== "depository") return null;
  if (account.subtype === "checking") return "checking";
  if (account.subtype === "savings" || account.subtype === "money market" || account.subtype === "cd") return "savings";
  return "other";
}

export function plaidFingerprint(itemId: string, transactionId: string) {
  return `plaid:${itemId}:${transactionId}`;
}

export function normalizePlaidTransaction(
  transaction: Plaid.Transaction,
  itemId: string,
  userId: string,
  accountId: string,
): Database["public"]["Tables"]["transactions"]["Insert"] | null {
  // Pending rows may change ID/amount before posting. Keep them in the raw
  // source table, and report only posted USD entries until FX is implemented.
  if (transaction.pending || transaction.iso_currency_code !== "USD") return null;
  const primary = transaction.personal_finance_category?.primary ?? "";
  const detailed = transaction.personal_finance_category?.detailed ?? "";
  let type: NormalizedTxnType = transaction.amount < 0 ? "refund" : "expense";
  if (primary === "TRANSFER_IN" || primary === "TRANSFER_OUT" || detailed === "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT") {
    type = "transfer";
  } else if (primary === "INCOME") {
    type = "income";
  }
  return {
    user_id: userId,
    account_id: accountId,
    fingerprint: plaidFingerprint(itemId, transaction.transaction_id),
    transaction_date: transaction.authorized_date ?? transaction.date,
    posting_date: transaction.date,
    raw_description: transaction.original_description || transaction.name,
    merchant: transaction.merchant_name,
    raw_amount: transaction.amount,
    normalized_spending_amount: type === "refund" ? -Math.abs(transaction.amount) : Math.abs(transaction.amount),
    bank_category: detailed || primary || null,
    bank_type: transaction.transaction_type ?? null,
    normalized_type: type,
    include_in_spending: type === "expense" || type === "refund",
  };
}
