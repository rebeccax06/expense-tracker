import "server-only";
import { z } from "zod";

const schema = z.object({
  PLAID_CLIENT_ID: z.string().min(1),
  PLAID_SECRET: z.string().min(1),
  PLAID_ENV: z.enum(["sandbox", "production"]).default("sandbox"),
  PLAID_TOKEN_ENCRYPTION_KEY: z.string().refine(
    (value) => /^[A-Za-z0-9+/]{43}=$/.test(value) && Buffer.from(value, "base64").length === 32,
    "Use a base64-encoded 32-byte encryption key",
  ),
  PLAID_REDIRECT_URI: z.url().optional(),
  PLAID_WEBHOOK_URL: z.url().optional(),
});

export function plaidConfig() {
  return schema.parse({
    PLAID_CLIENT_ID: process.env.PLAID_CLIENT_ID || undefined,
    PLAID_SECRET: process.env.PLAID_SECRET || undefined,
    PLAID_ENV: process.env.PLAID_ENV || undefined,
    PLAID_TOKEN_ENCRYPTION_KEY: process.env.PLAID_TOKEN_ENCRYPTION_KEY || undefined,
    PLAID_REDIRECT_URI: process.env.PLAID_REDIRECT_URI || undefined,
    PLAID_WEBHOOK_URL: process.env.PLAID_WEBHOOK_URL || undefined,
  });
}

export function plaidSetup() {
  try {
    const config = plaidConfig();
    return { configured: true, environment: config.PLAID_ENV, automaticSync: !!config.PLAID_WEBHOOK_URL };
  } catch {
    return { configured: false, environment: "sandbox" as const, automaticSync: false };
  }
}
