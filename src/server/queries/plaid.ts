import "server-only";
import { createClient } from "@/lib/supabase/server";
import { plaidSetup } from "@/lib/plaid/config";
import type { PlaidAccount } from "@/lib/supabase/database.types";

export interface PlaidConnectionSummary {
  id: string;
  institution_name: string;
  status: "connected" | "needs_attention" | "disconnected";
  last_synced_at: string | null;
  error_code: string | null;
  accounts: PlaidAccount[];
  excludedCurrencyCount: number;
}

export async function listPlaidConnections() {
  const setup = plaidSetup();
  if (!setup.configured) return { setup, connections: [] as PlaidConnectionSummary[], issue: null };
  const db = await createClient();
  const { data: items, error } = await db.from("plaid_items")
    .select("id,institution_name,status,last_synced_at,error_code")
    .eq("environment", setup.environment).order("created_at");
  if (error) return { setup, connections: [] as PlaidConnectionSummary[], issue: "Bank connections are currently unavailable. Please try again later." };
  const connections: PlaidConnectionSummary[] = [];
  for (const item of items ?? []) {
    const [{ data: accounts, error: accountsError }, { count, error: countError }] = await Promise.all([
      db.from("plaid_accounts").select("*").eq("item_id", item.id),
      db.from("plaid_transactions").select("plaid_transaction_id", { count: "exact", head: true })
        .eq("item_id", item.id).eq("excluded_reason", "non_usd").eq("is_removed", false),
    ]);
    if (accountsError || countError) throw new Error("Couldn't load connected accounts");
    connections.push({ ...item, accounts: accounts ?? [], excludedCurrencyCount: count ?? 0 });
  }
  return { setup, connections, issue: null };
}

export type PlaidConnectionsData = Awaited<ReturnType<typeof listPlaidConnections>>;
