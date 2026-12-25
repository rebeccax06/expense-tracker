"use client";

import { useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";

export function GoogleSignIn({ redirectTo = "/dashboard" }: { redirectTo?: string }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();

  async function signIn() {
    setPending(true);
    setError(undefined);

    try {
      const callback = new URL("/auth/callback", window.location.origin);
      callback.searchParams.set("next", redirectTo);
      const supabase = createClient();
      const { error } = await supabase.auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo: callback.toString() },
      });
      if (error) throw error;
    } catch {
      setError("Couldn't connect to Google sign-in. Please try again.");
      setPending(false);
    }
  }

  return (
    <div className="mb-4 space-y-4">
      <Button
        type="button"
        variant="outline"
        className="w-full"
        disabled={pending}
        onClick={signIn}
      >
        <svg viewBox="0 0 48 48" aria-hidden="true">
          <path fill="#4285F4" d="M43.61 24.46c0-1.36-.12-2.66-.35-3.92H24.4v7.42h10.77a9.2 9.2 0 0 1-4 6.04v5.02h6.48c3.79-3.49 5.96-8.64 5.96-14.56Z" />
          <path fill="#34A853" d="M24.4 44c5.4 0 9.93-1.79 13.25-4.98L31.17 34c-1.79 1.2-4.08 1.92-6.77 1.92-5.21 0-9.62-3.52-11.2-8.25H6.5v5.18A20 20 0 0 0 24.4 44Z" />
          <path fill="#FBBC05" d="M13.2 27.67A12 12 0 0 1 12.58 24c0-1.27.22-2.5.62-3.67v-5.18H6.5A20 20 0 0 0 4.4 24c0 3.23.77 6.29 2.1 8.85l6.7-5.18Z" />
          <path fill="#EA4335" d="M24.4 12.08c2.94 0 5.57 1.01 7.65 2.99l5.74-5.74C34.32 6.1 29.8 4 24.4 4A20 20 0 0 0 6.5 15.15l6.7 5.18c1.58-4.73 5.99-8.25 11.2-8.25Z" />
        </svg>
        {pending ? "Connecting to Google…" : "Continue with Google"}
      </Button>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="flex items-center gap-3 text-xs text-muted-foreground">
        <div className="h-px flex-1 bg-border" />
        <span>or continue with email</span>
        <div className="h-px flex-1 bg-border" />
      </div>
    </div>
  );
}
