"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireUser } from "@/lib/auth/user";
import { plaidDiagnostics } from "@/lib/plaid/diagnostics";
import {
  createPlaidLinkToken, disconnectPlaidItem, exchangePlaidToken,
  getPlaidItem, plaidErrorMessage, syncPlaidItem,
} from "@/server/services/plaid";

function refreshFinance() {
  for (const path of ["/accounts", "/transactions", "/dashboard", "/budget", "/trips"]) revalidatePath(path);
}

export async function startPlaidLink(itemId?: string) {
  const user = await requireUser();
  if (itemId !== undefined && !z.uuid().safeParse(itemId).success) return { ok: false as const, error: "Invalid connection" };
  try {
    return { ok: true as const, token: await createPlaidLinkToken(user.id, itemId) };
  } catch (error) {
    console.error("[Plaid] Link token creation failed", plaidDiagnostics(error));
    return { ok: false as const, error: plaidErrorMessage(error) };
  }
}

export async function finishPlaidLink(input: { publicToken: string; itemId?: string }) {
  const user = await requireUser();
  const parsed = z.object({ publicToken: z.string().max(512), itemId: z.uuid().optional() }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Invalid bank connection" };
  let id: string;
  try {
    if (parsed.data.itemId) {
      const { item } = await getPlaidItem(parsed.data.itemId, user.id);
      id = item.id;
    } else {
      if (!parsed.data.publicToken) return { ok: false as const, error: "Missing bank connection token" };
      id = await exchangePlaidToken(user.id, parsed.data.publicToken);
    }
  } catch (error) {
    return { ok: false as const, error: plaidErrorMessage(error) };
  }
  let warning: string | undefined;
  try {
    await syncPlaidItem(id, user.id);
  } catch (error) {
    // The token has already been saved. Offer Sync instead of creating a
    // second Item when a bank's initial transaction history isn't ready yet.
    warning = `Account connected. ${plaidErrorMessage(error)}`;
  }
  refreshFinance();
  return { ok: true as const, warning };
}

export async function syncPlaidConnection(itemId: string) {
  const user = await requireUser();
  if (!z.uuid().safeParse(itemId).success) return { ok: false as const, error: "Invalid connection" };
  try {
    const result = await syncPlaidItem(itemId, user.id);
    refreshFinance();
    return { ok: true as const, ...result };
  } catch (error) {
    revalidatePath("/accounts");
    return { ok: false as const, error: plaidErrorMessage(error) };
  }
}

export async function disconnectPlaidConnection(itemId: string) {
  const user = await requireUser();
  if (!z.uuid().safeParse(itemId).success) return { ok: false as const, error: "Invalid connection" };
  try {
    await disconnectPlaidItem(itemId, user.id);
    refreshFinance();
    return { ok: true as const };
  } catch (error) {
    return { ok: false as const, error: plaidErrorMessage(error) };
  }
}
