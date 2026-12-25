import { listAccounts, listFormats } from "@/server/queries/lookups";
import { AccountsClient } from "@/features/accounts/accounts-client";
import { requireUser } from "@/lib/auth/user";
import { listPlaidConnections } from "@/server/queries/plaid";

export default async function AccountsPage() {
  const user = await requireUser();
  const [accounts, formats, plaid] = await Promise.all([listAccounts(), listFormats(), listPlaidConnections()]);
  return <AccountsClient accounts={accounts} formats={formats} plaid={plaid} userId={user.id} />;
}
