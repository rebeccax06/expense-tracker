"use client";

import { useCallback, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Landmark, Link2, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import type { Account } from "@/server/queries/lookups";
import type { PlaidConnectionsData } from "@/server/queries/plaid";
import { disconnectPlaidConnection, startPlaidLink, syncPlaidConnection } from "@/server/actions/plaid";
import { PlaidLinkFlow, plaidSessionKey, type PlaidLinkSession } from "./plaid-link";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";

export function BankConnections({ data, accounts, userId }: { data: PlaidConnectionsData; accounts: Account[]; userId: string }) {
  const [session, setSession] = useState<PlaidLinkSession | null>(null);
  const [pending, startTransition] = useTransition();
  const [disconnectId, setDisconnectId] = useState<string | null>(null);
  const router = useRouter();
  const storageKey = plaidSessionKey(userId);
  const onDone = useCallback(() => { setSession(null); router.refresh(); }, [router]);

  function connect(itemId?: string) {
    startTransition(async () => {
      try {
        const result = await startPlaidLink(itemId);
        if (!result.ok) { toast.error(result.error); return; }
        const session = { token: result.token, itemId, expiresAt: Date.now() + 30 * 60 * 1000 };
        sessionStorage.setItem(storageKey, JSON.stringify(session));
        setSession(session);
      } catch { toast.error("Couldn't start the bank connection. Please try again."); }
    });
  }

  return (
    <section className="mb-8 space-y-4" aria-labelledby="bank-connections-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 id="bank-connections-title" className="flex items-center gap-2 text-lg font-semibold">
            <Landmark className="size-5" /> Bank connections
            {data.setup.configured && data.setup.environment === "sandbox" && <Badge variant="outline">Test mode</Badge>}
          </h2>
        </div>
        <Button disabled={!data.setup.configured || !!data.issue || pending || !!session} onClick={() => connect()}>
          <Link2 className="size-4" /> {pending ? "Working…" : "Connect bank"}
        </Button>
      </div>

      {!data.setup.configured && <Alert><AlertDescription>Bank connections are currently unavailable.</AlertDescription></Alert>}
      {data.issue && <Alert variant="destructive"><AlertDescription>{data.issue}</AlertDescription></Alert>}
      {session && accounts.some((account) => !data.connections.some((connection) => connection.accounts.some((mapping) => mapping.account_id === account.id))) && (
        <p className="text-sm text-muted-foreground">Previously imported transactions may appear twice when connecting the same account.</p>
      )}
      {session && <PlaidLinkFlow session={session} storageKey={storageKey} onDone={onDone} />}

      {data.connections.length === 0 && data.setup.configured && !data.issue && (
        <Card><CardContent className="space-y-2 p-4 text-sm text-muted-foreground">
          <p>No banks connected.</p>
        </CardContent></Card>
      )}
      <div className="grid gap-3 lg:grid-cols-2">
        {data.connections.map((connection) => (
          <Card key={connection.id}>
            <CardContent className="space-y-3 p-4">
              <div className="flex items-center justify-between gap-2">
                <p className="font-medium">{connection.institution_name}</p>
                <Badge variant={connection.status === "needs_attention" ? "destructive" : "secondary"}>
                  {connection.status === "needs_attention" ? "Needs attention" : connection.status === "disconnected" ? "Disconnected" : "Connected"}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                {connection.last_synced_at ? `Last synced ${new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(new Date(connection.last_synced_at))} UTC` : "Waiting for first sync"}
              </p>
              <ul className="space-y-2 text-sm">
                {connection.accounts.map((mapping) => {
                  const account = accounts.find((a) => a.id === mapping.account_id);
                  return <li key={mapping.id} className="flex items-center justify-between gap-3">
                    <span>{account?.name ?? "Account"}{account?.last_four ? ` ····${account.last_four}` : ""}</span>
                    <span className="font-medium tabular-nums">{mapping.current_balance == null || !mapping.balance_currency || mapping.balance_currency.length !== 3 ? "—" : new Intl.NumberFormat("en-US", { style: "currency", currency: mapping.balance_currency }).format(mapping.current_balance)}</span>
                  </li>;
                })}
              </ul>
              {connection.excludedCurrencyCount > 0 && <p className="text-xs text-amber-700 dark:text-amber-400">{connection.excludedCurrencyCount} {connection.excludedCurrencyCount === 1 ? "foreign-currency transaction is" : "foreign-currency transactions are"} excluded from spending totals.</p>}
              {connection.error_code && <p className="text-sm text-destructive">The latest update needs attention. Try Sync or Reconnect.</p>}
              {connection.status !== "disconnected" && <div className="flex flex-wrap gap-2">
                <Button variant="outline" size="sm" disabled={pending || !!session} onClick={() => startTransition(async () => {
                  try {
                    const result = await syncPlaidConnection(connection.id);
                    if (result.ok) toast.success("Available transactions synced");
                    else toast.error(result.error);
                    router.refresh();
                  } catch { toast.error("Couldn't sync. Please try again."); }
                })}><RefreshCw className="size-3.5" /> Sync</Button>
                <Button variant="outline" size="sm" disabled={pending || !!session} onClick={() => connect(connection.id)}>Reconnect</Button>
                <Button variant="ghost" size="sm" disabled={pending || !!session} onClick={() => setDisconnectId(connection.id)}>Disconnect</Button>
              </div>}
            </CardContent>
          </Card>
        ))}
      </div>
      <Dialog open={!!disconnectId} onOpenChange={(open) => !open && setDisconnectId(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Disconnect this institution?</DialogTitle><DialogDescription>Your accounts will stop syncing. Your saved transactions will be kept.</DialogDescription></DialogHeader>
          <DialogFooter>
            <Button variant="outline" disabled={pending} onClick={() => setDisconnectId(null)}>Cancel</Button>
            <Button variant="destructive" disabled={pending} onClick={() => {
              if (!disconnectId) return;
              startTransition(async () => {
                try {
                  const result = await disconnectPlaidConnection(disconnectId);
                  if (result.ok) { toast.success("Institution disconnected"); setDisconnectId(null); router.refresh(); }
                  else toast.error(result.error);
                } catch { toast.error("Couldn't disconnect. Please try again."); }
              });
            }}>{pending ? "Disconnecting…" : "Disconnect"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
