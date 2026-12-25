import test from "node:test";
import assert from "node:assert/strict";
import { transactionAmount } from "../src/domain/transactions/amount.ts";
import { effectiveSpending } from "../src/domain/transactions/normalization.ts";
import { fetchAllRows } from "../src/server/queries/pagination.ts";

const row = (type, amount, include = true) => ({
  normalized_spending_amount: amount,
  normalized_type: type,
  resolved_type: type,
  include_in_spending: include,
});

test("income and transfers retain their amounts without increasing spending", () => {
  const salary = row("income", 2500, false);
  const transfer = row("transfer", 800, false);
  assert.equal(transactionAmount(salary), -2500);
  assert.equal(transactionAmount(transfer), 800);
  assert.equal(effectiveSpending(salary), 0);
  assert.equal(effectiveSpending(transfer), 0);
  assert.equal(effectiveSpending(row("income", 2500)), 0);
  assert.equal(effectiveSpending(row("transfer", 800)), 0);
});

test("excluded purchases still display their amount; refunds reduce spending", () => {
  const excluded = row("expense", 45, false);
  assert.equal(transactionAmount(excluded), 45);
  assert.equal(effectiveSpending(excluded), 0);
  const refund = row("refund", 12);
  assert.equal(transactionAmount(refund), -12);
  assert.equal(effectiveSpending(refund), -12);
  assert.equal(transactionAmount({ ...row("expense", -45), amount_override: 30 }), 30);
  assert.equal(transactionAmount({ ...row("expense", 45), display_amount: 0 }), 0);
  assert.equal(transactionAmount(row("adjustment", -5)), -5);
});

test("all history contributes to totals beyond one page, including refunds on older pages", async () => {
  const history = [
    ...Array.from({ length: 1200 }, () => row("expense", 10)),
    row("refund", 50), row("income", 2500), row("transfer", 800),
  ];
  for (const cap of [500, 137]) {
    const result = await fetchAllRows(async (from, to) => ({
      data: history.slice(from, Math.min(to + 1, from + cap)), error: null,
    }));
    assert.equal(result.length, 1203);
    assert.equal(result.reduce((sum, txn) => sum + effectiveSpending(txn), 0), 11950);
  }
});

test("a failed later page fails the report instead of returning a partial total", async () => {
  const error = new Error("Page unavailable");
  await assert.rejects(fetchAllRows(async (from) => from === 0
    ? { data: [row("expense", 10)], error: null }
    : { data: null, error }), /Page unavailable/);
  assert.deepEqual(await fetchAllRows(async () => ({ data: [], error: null })), []);
});
