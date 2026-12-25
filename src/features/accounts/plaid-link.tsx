"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { usePlaidLink } from "react-plaid-link";
import { toast } from "sonner";
import { finishPlaidLink } from "@/server/actions/plaid";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";

export const plaidSessionKey = (userId: string) => `expense-tracker:plaid:${userId}`;
export type PlaidLinkSession = { token: string; itemId?: string; expiresAt: number };

export function PlaidLinkFlow({ session, storageKey, receivedRedirectUri, onDone }: {
  session: PlaidLinkSession;
  storageKey: string;
  receivedRedirectUri?: string;
  onDone: () => void;
}) {
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string>();
  const opened = useRef(false);
  const onSuccess = useCallback((publicToken: string | null) => {
    startTransition(async () => {
      try {
        const result = await finishPlaidLink({ publicToken: publicToken ?? "", itemId: session.itemId });
        if (!result.ok) { setMessage(result.error); return; }
        sessionStorage.removeItem(storageKey);
        if (result.warning) toast.warning(result.warning);
        else toast.success(session.itemId ? "Bank connection updated" : "Bank connected");
        onDone();
      } catch {
        setMessage("Couldn't confirm the connection. Check Accounts before trying again.");
      }
    });
  }, [onDone, session.itemId, storageKey]);

  const { open, ready, error } = usePlaidLink({
    token: session.token,
    receivedRedirectUri,
    onSuccess,
    onExit: (error) => {
      sessionStorage.removeItem(storageKey);
      if (error) setMessage("The bank connection was not completed. Close this window and try again.");
      else onDone();
    },
  });

  useEffect(() => {
    if (ready && !opened.current) { opened.current = true; open(); }
  }, [ready, open]);

  return (
    <div className="space-y-3 rounded-lg border p-4" role="status">
      <p className="text-sm">{pending ? "Connecting your account…" : "Complete sign-in to connect your account."}</p>
      {(message || error) && (
        <Alert variant="destructive">
          <AlertDescription>{message ?? "Couldn't load Plaid. Please try again."}</AlertDescription>
        </Alert>
      )}
      <div className="flex gap-2">
        <Button variant="outline" disabled={!ready || pending} onClick={() => open()}>Continue</Button>
        <Button variant="ghost" disabled={pending} onClick={() => {
          sessionStorage.removeItem(storageKey);
          onDone();
        }}>Close</Button>
      </div>
    </div>
  );
}
