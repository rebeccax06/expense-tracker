/** Select only diagnostic identifiers; SDK errors can contain credentials. */
export function plaidDiagnostics(error: unknown) {
  const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
  const source = record(error);
  const body = record(source.body);
  const identifier = (value: unknown, pattern: RegExp) =>
    typeof value === "string" && pattern.test(value) ? value : undefined;
  // Do not log the message itself: it may quote submitted values. Extract
  // only fixed field names so an INVALID_FIELD response can be diagnosed.
  const message = body.error_code === "INVALID_FIELD" && typeof body.error_message === "string"
    ? body.error_message.slice(0, 4000) : "";
  const fields = [
    ["redirect_uri", /\bredirect[_\s]+uri\b/i],
    ["webhook", /\bwebhook\b/i],
    ["account_filters", /\baccount_filters\b/i],
    ["account_subtypes", /\baccount_subtypes\b/i],
    ["transactions.days_requested", /\bdays_requested\b/i],
    ["user.client_user_id", /\bclient_user_id\b/i],
    ["country_codes", /\bcountry_codes\b/i],
    ["products", /\bproducts\b/i],
    ["language", /\blanguage\b/i],
    ["client_name", /\bclient_name\b/i],
  ] as const;
  const invalidFields = fields.filter(([, pattern]) => pattern.test(message)).map(([field]) => field);

  return {
    ...(invalidFields.length ? { invalid_fields: invalidFields } : {}),
    error_code: identifier(body.error_code, /^[A-Z][A-Z0-9_]{0,99}$/),
    error_type: identifier(body.error_type, /^[A-Z][A-Z0-9_]{0,99}$/),
    request_id: identifier(body.request_id, /^[a-zA-Z0-9_-]{1,100}$/),
    status: typeof source.statusCode === "number" && Number.isInteger(source.statusCode)
      && source.statusCode >= 400 && source.statusCode <= 599 ? source.statusCode : undefined,
  };
}
