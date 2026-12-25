import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { createPlaidClient } from "@/lib/plaid/client";
import { plaidSetup } from "@/lib/plaid/config";
import { verifyPlaidWebhook } from "@/lib/plaid/webhook-verification";
import { createAdminClient } from "@/lib/supabase/admin";
import { syncPlaidItem } from "@/server/services/plaid";

export const runtime = "nodejs";
export const maxDuration = 60;

const payloadSchema = z.object({
  webhook_type: z.string(), webhook_code: z.string(), item_id: z.string().nullable().optional(),
  error: z.object({ error_code: z.string() }).nullable().optional(),
});

export async function POST(request: Request) {
  const setup = plaidSetup();
  if (!setup.configured) return NextResponse.json({ error: "Not configured" }, { status: 503 });
  const body = await request.text();
  if (Buffer.byteLength(body) > 128 * 1024) return NextResponse.json({ error: "Payload too large" }, { status: 413 });
  try {
    const verified = await verifyPlaidWebhook(body, request.headers.get("plaid-verification"), async (keyId) => {
      const response = await createPlaidClient().webhook.getVerificationKey({ key_id: keyId });
      return response.key;
    });
    if (!verified) return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  } catch {
    return NextResponse.json({ error: "Verification unavailable" }, { status: 503 });
  }
  let payload;
  try { payload = payloadSchema.parse(JSON.parse(body)); } catch {
    return NextResponse.json({ error: "Invalid payload" }, { status: 400 });
  }
  if (!payload.item_id) return NextResponse.json({ received: true });
  const db = createAdminClient();
  const { data: item, error } = await db.from("plaid_items").select("id,status")
    .eq("plaid_item_id", payload.item_id).eq("environment", setup.environment).maybeSingle();
  if (error) return NextResponse.json({ error: "Connection lookup unavailable" }, { status: 503 });
  if (!item || item.status === "disconnected") return NextResponse.json({ received: true });
  try {
    if (payload.webhook_type === "TRANSACTIONS" && payload.webhook_code === "SYNC_UPDATES_AVAILABLE") {
      await syncPlaidItem(item.id);
    } else if (payload.webhook_type === "ITEM" && payload.webhook_code === "ERROR") {
      const { error: updateError } = await db.from("plaid_items").update({
        status: "needs_attention", error_code: payload.error?.error_code ?? "ITEM_ERROR",
      }).eq("id", item.id).neq("status", "disconnected");
      if (updateError) throw updateError;
    } else {
      return NextResponse.json({ received: true });
    }
    for (const path of ["/accounts", "/transactions", "/dashboard", "/budget", "/trips"]) revalidatePath(path);
    return NextResponse.json({ received: true });
  } catch {
    // Non-2xx asks Plaid to retry; cursor and rows are committed atomically.
    return NextResponse.json({ error: "Sync temporarily unavailable" }, { status: 503 });
  }
}
