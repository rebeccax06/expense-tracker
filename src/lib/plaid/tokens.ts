import "server-only";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { plaidConfig } from "./config";

// Access tokens never enter browser responses. Encrypt them before storing
// them in the table that is accessible only to Supabase's service role.
export function encryptAccessToken(token: string, itemId: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(plaidConfig().PLAID_TOKEN_ENCRYPTION_KEY, "base64"), iv);
  cipher.setAAD(Buffer.from(itemId));
  const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), encrypted.toString("base64")].join(":");
}

export function decryptAccessToken(value: string, itemId: string) {
  const [version, iv, tag, encrypted] = value.split(":");
  if (version !== "v1" || !iv || !tag || !encrypted) throw new Error("Invalid stored token");
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(plaidConfig().PLAID_TOKEN_ENCRYPTION_KEY, "base64"), Buffer.from(iv, "base64"));
  decipher.setAAD(Buffer.from(itemId));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(encrypted, "base64")), decipher.final()]).toString("utf8");
}
