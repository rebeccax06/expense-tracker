import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { normalizePlaidTransaction, plaidAccountType } from "../src/domain/plaid/normalization.ts";
import { collectPlaidUpdate } from "../src/domain/plaid/sync.ts";
import { verifyPlaidWebhook } from "../src/lib/plaid/webhook-verification.ts";

const transaction = (id = "t1", patch = {}) => ({
  transaction_id: id, account_id: "bank-account", amount: 42.50,
  date: "2026-12-21", authorized_date: "2026-12-20", name: "Merchant",
  merchant_name: "Merchant", original_description: "MERCHANT 123",
  iso_currency_code: "USD", pending: false, personal_finance_category: null,
  ...patch,
});
const normalize = (patch) => normalizePlaidTransaction(transaction("t1", patch), "item", "user", "account");
const page = (patch = {}) => ({ added: [], modified: [], removed: [], next_cursor: "end", has_more: false, ...patch });

test("bank accounts map by account type without creating a separate debit feed", () => {
  assert.equal(plaidAccountType({ type: "depository", subtype: "checking" }), "checking");
  assert.equal(plaidAccountType({ type: "depository", subtype: "savings" }), "savings");
  assert.equal(plaidAccountType({ type: "credit", subtype: "credit card" }), "credit_card");
  assert.equal(plaidAccountType({ type: "investment", subtype: "roth" }), null);
});

test("posted purchases, refunds, interest, and internal transfers use spending semantics", () => {
  assert.equal(normalize({}).normalized_spending_amount, 42.50);
  assert.equal(normalize({}).transaction_date, "2026-12-20");
  assert.equal(normalize({}).posting_date, "2026-12-21");
  assert.equal(normalize({ amount: -10 }).normalized_type, "refund");
  assert.equal(normalize({ amount: -10 }).normalized_spending_amount, -10);
  const income = normalize({ amount: -3, personal_finance_category: { primary: "INCOME", detailed: "INCOME_INTEREST_EARNED" } });
  assert.equal(income.normalized_type, "income");
  assert.equal(income.include_in_spending, false);
  for (const primary of ["TRANSFER_IN", "TRANSFER_OUT"]) {
    const transfer = normalize({ personal_finance_category: { primary, detailed: "ACCOUNT_TRANSFER" } });
    assert.equal(transfer.normalized_type, "transfer");
    assert.equal(transfer.include_in_spending, false);
  }
  assert.equal(normalize({ personal_finance_category: { primary: "LOAN_PAYMENTS", detailed: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" } }).normalized_type, "transfer");
});

test("pending and non-USD amounts cannot inflate USD spending", () => {
  assert.equal(normalize({ pending: true }), null);
  assert.equal(normalize({ iso_currency_code: "GTQ", amount: 350 }), null);
  assert.equal(normalize({ iso_currency_code: null }), null);
});

test("source identity stays stable when a posted amount or description changes", () => {
  assert.equal(normalize({ amount: 12 }).fingerprint, normalize({ amount: 25, name: "New merchant" }).fingerprint);
});

test("sync collects all pages and applies later changes/removals", async () => {
  const cursors = [];
  const pages = [
    page({ added: [transaction("a"), transaction("b")], next_cursor: "middle", has_more: true }),
    page({ modified: [transaction("a", { amount: 99 })], removed: [{ transaction_id: "b" }] }),
  ];
  const result = await collectPlaidUpdate("start", async (cursor) => { cursors.push(cursor); return pages.shift(); });
  assert.deepEqual(cursors, ["start", "middle"]);
  assert.equal(result.upserts.length, 1);
  assert.equal(result.upserts[0].amount, 99);
  assert.deepEqual(result.removed, ["b"]);
  assert.equal(result.nextCursor, "end");
});

test("pagination mutation discards partial pages and retries from the original cursor", async () => {
  const cursors = [];
  let calls = 0;
  const result = await collectPlaidUpdate("original", async (cursor) => {
    cursors.push(cursor);
    calls++;
    if (calls === 1) return page({ added: [transaction("discard")], next_cursor: "partial", has_more: true });
    if (calls === 2) throw { body: { error_code: "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" } };
    return page({ added: [transaction("keep")] });
  });
  assert.deepEqual(cursors, ["original", "partial", "original"]);
  assert.deepEqual(result.upserts.map((t) => t.transaction_id), ["keep"]);
});

test("a failed page never yields a cursor to persist", async () => {
  await assert.rejects(collectPlaidUpdate(null, async () => { throw new Error("Network unavailable"); }), /Network unavailable/);
});

test("webhook accepts a valid signed body and rejects changed, stale, future, or unsigned bodies", async () => {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = await exportJWK(publicKey);
  const body = JSON.stringify({ webhook_type: "TRANSACTIONS", item_id: "test-item" });
  const now = Math.floor(Date.now() / 1000);
  const sign = (iat) => new SignJWT({ request_body_sha256: createHash("sha256").update(body).digest("hex") })
    .setProtectedHeader({ alg: "ES256", kid: "test-key" }).setIssuedAt(iat).sign(privateKey);
  const load = async () => jwk;
  const valid = await sign(now);
  assert.equal(await verifyPlaidWebhook(body, valid, load), true);
  assert.equal(await verifyPlaidWebhook(body + " ", valid, load), false);
  assert.equal(await verifyPlaidWebhook(body, await sign(now - 600), load), false);
  assert.equal(await verifyPlaidWebhook(body, await sign(now + 60), load), false);
  assert.equal(await verifyPlaidWebhook(body, valid, async () => ({ ...jwk, expired_at: now })), false);
  assert.equal(await verifyPlaidWebhook(body, null, load), false);
  assert.equal(await verifyPlaidWebhook(body, "bad-token", load), false);
});
