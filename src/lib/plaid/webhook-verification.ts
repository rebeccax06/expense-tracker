import { createHash, timingSafeEqual } from "node:crypto";
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK } from "jose";

export async function verifyPlaidWebhook(
  body: string,
  signature: string | null,
  loadKey: (id: string) => Promise<JWK & { expired_at?: number | null }>,
): Promise<boolean> {
  if (!signature || signature.length > 4096) return false;
  let header;
  try { header = decodeProtectedHeader(signature); } catch { return false; }
  if (header.alg !== "ES256" || typeof header.kid !== "string" || header.kid.length > 256) return false;
  // A key-service/network failure propagates so Plaid can retry the webhook.
  const jwk = await loadKey(header.kid);
  if (jwk.expired_at != null) return false;
  try {
    const key = await importJWK(jwk, "ES256");
    const { payload } = await jwtVerify(signature, key, { algorithms: ["ES256"], maxTokenAge: "5 min", clockTolerance: 5 });
    if (typeof payload.iat !== "number" || payload.iat > Date.now() / 1000 + 5) return false;
    const expected = payload.request_body_sha256;
    if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected)) return false;
    const actual = createHash("sha256").update(body).digest();
    return timingSafeEqual(actual, Buffer.from(expected, "hex"));
  } catch {
    return false;
  }
}
