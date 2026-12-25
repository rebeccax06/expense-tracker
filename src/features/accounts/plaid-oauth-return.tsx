"use client";

import { useCallback, useSyncExternalStore } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { PlaidLinkFlow, plaidSessionKey, type PlaidLinkSession } from "./plaid-link";

const subscribe = () => () => {};

export function PlaidOAuthReturn({ userId }: { userId: string }) {
  const router = useRouter();
  const storageKey = plaidSessionKey(userId);
  const readSession = useCallback(() => {
    try {
      const stored = sessionStorage.getItem(storageKey);
      return stored && JSON.parse(stored).expiresAt > Date.now() ? stored : null;
    } catch { return null; }
  }, [storageKey]);
  const stored = useSyncExternalStore(subscribe, readSession, () => null);
  const onDone = useCallback(() => router.replace("/accounts"), [router]);
  let session: PlaidLinkSession | null = null;
  try {
    const value = stored ? JSON.parse(stored) : null;
    if (typeof value?.token === "string" && typeof value?.expiresAt === "number"
      && (value.itemId === undefined || typeof value.itemId === "string")) session = value;
  } catch { /* Missing/expired session: start again from Accounts. */ }
  return (
    <div className="mx-auto max-w-lg space-y-4">
      <h1 className="text-2xl font-semibold">Finish connecting your bank</h1>
      {session ? <PlaidLinkFlow session={session} storageKey={storageKey} receivedRedirectUri={window.location.href} onDone={onDone} />
        : <p className="text-sm text-muted-foreground">Return to Accounts to start a new connection.</p>}
      <Link href="/accounts" className="text-sm underline">Return to Accounts</Link>
    </div>
  );
}
