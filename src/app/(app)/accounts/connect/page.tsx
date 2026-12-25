import { requireUser } from "@/lib/auth/user";
import { PlaidOAuthReturn } from "@/features/accounts/plaid-oauth-return";

export default async function BankOAuthReturnPage() {
  const user = await requireUser();
  return <PlaidOAuthReturn userId={user.id} />;
}
