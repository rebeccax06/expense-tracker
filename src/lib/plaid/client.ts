import "server-only";
import { PlaidClient, PlaidEnvironment } from "plaid";
import { plaidConfig } from "./config";

export function createPlaidClient() {
  const config = plaidConfig();
  return new PlaidClient({
    environment: PlaidEnvironment[config.PLAID_ENV === "sandbox" ? "Sandbox" : "Production"],
    clientId: config.PLAID_CLIENT_ID,
    secret: config.PLAID_SECRET,
    version: "2020-09-14",
    timeoutInSeconds: 15,
    maxRetries: 0,
  });
}
