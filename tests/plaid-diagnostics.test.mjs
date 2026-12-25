import test from "node:test";
import assert from "node:assert/strict";
import { plaidDiagnostics } from "../src/lib/plaid/diagnostics.ts";

test("Plaid diagnostics omit credentials, messages, and request bodies", () => {
  const error = {
    statusCode: 400,
    message: "sensitive message",
    body: {
      error_code: "INVALID_FIELD",
      error_type: "INVALID_REQUEST",
      request_id: "request-123",
      error_message: "sensitive response",
      access_token: "sensitive token",
    },
    request: { client_id: "sensitive id", secret: "sensitive secret" },
  };
  assert.deepEqual(plaidDiagnostics(error), {
    error_code: "INVALID_FIELD", error_type: "INVALID_REQUEST", request_id: "request-123", status: 400,
  });
  assert.equal(JSON.stringify(plaidDiagnostics(error)).includes("sensitive"), false);
});

test("malformed or non-Plaid errors do not leak arbitrary strings", () => {
  for (const error of [null, "secret", new Error("secret"), {
    statusCode: 200,
    body: { error_code: "access-token-secret", error_type: { secret: "secret" }, request_id: "secret\nmessage" },
  }]) {
    assert.deepEqual(plaidDiagnostics(error), {
      error_code: undefined, error_type: undefined, request_id: undefined, status: undefined,
    });
  }
});

test("invalid field diagnostics report field names without their submitted values", () => {
  for (const [message, fields] of [
    ["redirect_uri is not registered: https://private.example/accounts/connect", ["redirect_uri"]],
    ["webhook must be a valid URL: sensitive-value", ["webhook"]],
    ["invalid account_filters.depository.account_subtypes: sensitive-value", ["account_filters", "account_subtypes"]],
    ["transactions.days_requested is invalid: sensitive-value", ["transactions.days_requested"]],
  ]) {
    const result = plaidDiagnostics({ body: { error_code: "INVALID_FIELD", error_message: message } });
    assert.deepEqual(result.invalid_fields, fields);
    assert.equal(JSON.stringify(result).includes("sensitive-value"), false);
    assert.equal(JSON.stringify(result).includes("private.example"), false);
  }
});
