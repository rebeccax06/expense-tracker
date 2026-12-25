import "server-only";
import { randomUUID } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { createPlaidClient } from "@/lib/plaid/client";
import { plaidConfig } from "@/lib/plaid/config";
import { decryptAccessToken, encryptAccessToken } from "@/lib/plaid/tokens";
import { plaidAccountType, normalizePlaidTransaction } from "@/domain/plaid/normalization";
import { collectPlaidUpdate } from "@/domain/plaid/sync";

export function plaidErrorCode(error: unknown): string | undefined {
  return (error as { body?: { error_code?: string } })?.body?.error_code;
}

export function plaidErrorMessage(error: unknown): string {
  const code = plaidErrorCode(error);
  if (code === "ITEM_LOGIN_REQUIRED" || code === "ITEM_LOCKED" || code === "ITEM_ACCESS_NOT_GRANTED") {
    return "Your bank needs you to reconnect this connection.";
  }
  if (code === "INVALID_CLIENT_ID" || code === "INVALID_API_KEYS") return "Bank connections are currently unavailable. Please try again later.";
  if (code === "INSTITUTION_NOT_RESPONDING" || code === "INSTITUTION_DOWN") return "This institution is temporarily unavailable. Try again later.";
  if (code === "PRODUCT_NOT_READY") return "Your transaction history is still loading. Try Sync again shortly.";
  if ((error as { code?: string })?.code === "23505") return "This institution is already connected. Use Reconnect to update it.";
  if ((error as { code?: string })?.code === "40001") return "Another sync finished first. Please try Sync again.";
  return "Couldn't connect your bank. Please try again.";
}

// Never log SDK errors: they can contain access tokens/client secrets in the
// request config. Return only curated messages to the browser.
export async function getPlaidItem(itemId: string, userId?: string) {
  const db = createAdminClient();
  let query = db.from("plaid_items").select("*").eq("id", itemId);
  if (userId) query = query.eq("user_id", userId);
  const { data: item, error } = await query.single();
  if (error || !item || item.status === "disconnected") throw new Error("Connection not available");
  if (item.environment !== plaidConfig().PLAID_ENV) throw new Error("Connection belongs to another environment");
  const { data: credentials, error: tokenError } = await db.from("plaid_credentials")
    .select("encrypted_access_token").eq("item_id", item.id).single();
  if (tokenError || !credentials) throw new Error("Connection credentials not available");
  return { item, accessToken: decryptAccessToken(credentials.encrypted_access_token, item.id) };
}

export async function createPlaidLinkToken(userId: string, itemId?: string) {
  const config = plaidConfig();
  const existing = itemId ? await getPlaidItem(itemId, userId) : null;
  const data = await createPlaidClient().link.createToken({
    user: { client_user_id: userId },
    client_name: "Expense Tracker",
    country_codes: ["US"],
    language: "en",
    ...(existing ? { access_token: existing.accessToken, update: { account_selection_enabled: true } } : {
      products: ["transactions"],
      transactions: { days_requested: 730 },
      account_filters: { depository: { account_subtypes: ["all"] }, credit: { account_subtypes: ["credit card"] } },
    }),
    ...(config.PLAID_REDIRECT_URI ? { redirect_uri: config.PLAID_REDIRECT_URI } : {}),
    ...(config.PLAID_WEBHOOK_URL ? { webhook: config.PLAID_WEBHOOK_URL } : {}),
  });
  return data.link_token;
}

export async function exchangePlaidToken(userId: string, publicToken: string) {
  const plaid = createPlaidClient();
  const data = await plaid.item.exchangePublicToken({ public_token: publicToken });
  const id = randomUUID();
  let saved = false;
  try {
    const details = await plaid.item.get({ access_token: data.access_token });
    const institutionId = details.item.institution_id ?? null;
    const institution = institutionId ? await plaid.institutions.getById({ institution_id: institutionId, country_codes: ["US"] }) : null;
    const { error } = await createAdminClient().rpc("register_plaid_item", {
      p_id: id,
      p_user_id: userId,
      p_plaid_item_id: data.item_id,
      p_environment: plaidConfig().PLAID_ENV,
      p_institution_id: institutionId,
      p_institution_name: institution?.institution.name ?? "Financial institution",
      p_encrypted_token: encryptAccessToken(data.access_token, id),
    });
    if (error) throw error;
    saved = true;
  } finally {
    // Avoid a billable orphan when setup or duplicate detection rejects an Item.
    if (!saved) await plaid.item.remove({ access_token: data.access_token }).catch(() => undefined);
  }
  return id;
}

export async function syncPlaidItem(itemId: string, userId?: string) {
  const { item, accessToken } = await getPlaidItem(itemId, userId);
  const plaid = createPlaidClient();
  const db = createAdminClient();
  try {
    const { data: mappings, error: mappingError } = await db.from("plaid_accounts")
      .select("plaid_account_id,account_id").eq("item_id", item.id);
    if (mappingError) throw mappingError;
    const accountIds = new Map((mappings ?? []).map((a) => [a.plaid_account_id, a.account_id]));
    const accountData = await plaid.accounts.get({ access_token: accessToken });
    const accounts = accountData.accounts.flatMap((account) => {
      const type = plaidAccountType(account);
      if (!type) return []; // Brokerage/retirement activity is a separate increment.
      const id = accountIds.get(account.account_id) ?? randomUUID();
      accountIds.set(account.account_id, id);
      return [{
        plaid_account_id: account.account_id,
        account_id: id,
        name: account.name,
        account_type: type,
        last_four: account.mask && /^[0-9]{3,4}$/.test(account.mask) ? account.mask : null,
        currency: account.balances.iso_currency_code ?? account.balances.unofficial_currency_code ?? "USD",
        current_balance: account.balances.current,
        available_balance: account.balances.available,
        balance_currency: account.balances.iso_currency_code ?? account.balances.unofficial_currency_code,
      }];
    });
    const update = await collectPlaidUpdate(item.cursor, async (cursor) => {
      const data = await plaid.transactions.sync({
        access_token: accessToken,
        ...(cursor !== null ? { cursor } : {}),
        count: 500,
        options: { include_original_description: true },
      });
      return data;
    });
    const upserts = update.upserts.flatMap((transaction) => {
      const accountId = accountIds.get(transaction.account_id);
      if (!accountId) return [];
      return [{
        transaction_id: transaction.transaction_id,
        raw: transaction,
        excluded_reason: transaction.pending ? "pending" : transaction.iso_currency_code !== "USD" ? "non_usd" : null,
        normalized: normalizePlaidTransaction(transaction, item.id, item.user_id, accountId),
      }];
    });
    const { error } = await db.rpc("apply_plaid_sync", {
      p_item_id: item.id,
      p_expected_cursor: item.cursor,
      p_next_cursor: update.nextCursor,
      p_accounts: accounts,
      p_upserts: upserts,
      p_removed: update.removed,
    });
    if (error) throw error;
    return { updated: upserts.length, removed: update.removed.length };
  } catch (error) {
    const code = plaidErrorCode(error);
    if (code) {
      await db.from("plaid_items").update({
        error_code: code,
        ...(code === "ITEM_LOGIN_REQUIRED" || code === "ITEM_ACCESS_NOT_GRANTED" ? { status: "needs_attention" as const } : {}),
      }).eq("id", item.id).neq("status", "disconnected");
    }
    throw error;
  }
}

export async function disconnectPlaidItem(itemId: string, userId: string) {
  const { item, accessToken } = await getPlaidItem(itemId, userId);
  try {
    await createPlaidClient().item.remove({ access_token: accessToken });
  } catch (error) {
    // If remote removal succeeded but the subsequent database write failed,
    // a retry must still be able to finish deleting the local credentials.
    if (!["INVALID_ACCESS_TOKEN", "ITEM_NOT_FOUND"].includes(plaidErrorCode(error) ?? "")) throw error;
  }
  const { error } = await createAdminClient().rpc("disconnect_plaid_item", { p_item_id: item.id });
  if (error) throw error;
}
