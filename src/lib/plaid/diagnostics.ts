/** Select only diagnostic identifiers; SDK errors can contain credentials. */
export function plaidDiagnostics(error: unknown) {
  const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
  const source = record(error);
  const body = record(source.body);
  const identifier = (value: unknown, pattern: RegExp) =>
    typeof value === "string" && pattern.test(value) ? value : undefined;

  return {
    error_code: identifier(body.error_code, /^[A-Z][A-Z0-9_]{0,99}$/),
    error_type: identifier(body.error_type, /^[A-Z][A-Z0-9_]{0,99}$/),
    request_id: identifier(body.request_id, /^[a-zA-Z0-9_-]{1,100}$/),
    status: typeof source.statusCode === "number" && Number.isInteger(source.statusCode)
      && source.statusCode >= 400 && source.statusCode <= 599 ? source.statusCode : undefined,
  };
}
