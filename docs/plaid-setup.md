# Plaid setup and incremental rollout

Increment 1 connects bank/card accounts, stores their latest balances, and
syncs posted USD transactions into the existing spending dashboard. It includes
manual sync, signed transaction webhooks, OAuth return handling, reconnect,
and disconnect. Existing CSV imports remain available.

The intended accounts are Chase checking (including debit purchases), Chase
credit cards, Marcus savings/HYSA, Robinhood Gold Card, and Robinhood brokerage.
The exact live availability of each account must be checked in Plaid Link.
Gold Card and brokerage are separate products/connections. This increment
requests **Transactions**, not Investments; brokerage and Roth IRA support
will be a separate change.

## Configure

1. Apply `supabase/migrations/0005_plaid_connections.sql` in Supabase's SQL
   Editor if the database already has migrations 0001–0004. For a fresh
   database, apply all migrations in order, or use `supabase/schema.sql`.
   Do not rerun the full one-shot schema against an existing database.
2. Create a Plaid developer account and start with Sandbox. Sandbox uses
   simulated accounts, not your real bank information. Live connections need
   Production access with Transactions enabled and institution OAuth access
   where required.
3. Set these **server-only** values in `.env.local` and in the hosting
   environment:

   ```dotenv
   PLAID_CLIENT_ID=your-client-id
   PLAID_SECRET=your-sandbox-secret
   PLAID_ENV=sandbox
   PLAID_TOKEN_ENCRYPTION_KEY=your-base64-32-byte-key
   PLAID_REDIRECT_URI=http://localhost:3000/accounts/connect
   PLAID_WEBHOOK_URL=
   ```

   Generate the encryption key once with `openssl rand -base64 32`. Keep it
   stable and backed up. Replacing it makes existing encrypted access tokens
   unreadable. Do not prefix these settings with `NEXT_PUBLIC_`.
   `SUPABASE_SERVICE_ROLE_KEY` must also be configured for backend sync.
4. Add the exact `PLAID_REDIRECT_URI` to Plaid Dashboard's allowed redirect
   URIs. For deployment use `https://your-domain/accounts/connect`.
   The return flow resumes the original Link session; this is separate from
   the Google/Supabase `/auth/callback` route.
5. For automatic sync, deploy the app and set
   `PLAID_WEBHOOK_URL=https://your-domain/api/plaid/webhook` **before linking**.
   The webhook must be publicly reachable over HTTPS. For an existing Item,
   update its webhook URL using Plaid's `/item/webhook/update` endpoint.
   Local testing without a public webhook uses the **Sync** button.
6. Restart the dev server. Open **Accounts → Connect bank**. In Sandbox,
   choose a simulated institution and use Plaid's sandbox credentials
   (`user_good` / `pass_good`, where the test institution asks for credentials).
   Initial history can arrive asynchronously; press Sync again after it is
   ready, or let the webhook retrieve it.

For live accounts, switch to the Production secret and `PLAID_ENV=production`.
Sandbox connections are kept separate and not shown in Production mode.
Plaid's plan, approvals, history depth, and institution availability determine
which real accounts and data can be retrieved. Sync retrieves data Plaid has
already fetched; it does not force a bank refresh.

## Current behavior and limits

- Chase debit activity belongs to checking; do not create a second debit feed.
- Only one active connection per institution/environment is allowed per user.
  Select the needed accounts together in Link; use Reconnect to repair consent
  or select additional accounts where the institution supports it.
- Transactions are stored by Plaid Item + transaction ID. Added, modified, and
  removed records are applied with their cursor in one database transaction.
  Concurrent or failed updates cannot silently advance the cursor.
- Manual category, trip, and note overrides survive syncs and source removals.
- Access tokens are encrypted with AES-256-GCM and stored in a table with no
  browser grants. Every interactive action checks the authenticated owner.
  Webhooks verify Plaid's ES256 signature, age, and exact raw-body digest.
- Pending entries stay in source data until posted. Only posted USD entries
  reach spending totals. Other currencies are retained and counted in the
  connection panel for the later FX increment.
- Bank-provided transfer and credit-card-payment categories are excluded from
  spending. Matching two sides of a transfer and reviewing uncertain matches
  will be a separate feature.
- CSV records and Plaid history are **not automatically reconciled**. Avoid
  connecting overlapping imported history until reconciliation is implemented.
  Disconnecting and adding the same institution again can also create a new
  source/account history. Use Reconnect for an existing connection.
- Balances are the latest cached bank balances, not real-time quotes or a
  historical balance chart. Investment holdings, performance, and contributions
  are not implemented in this increment.
- Disconnect calls Plaid's Item removal endpoint, deletes the saved token,
  stops future syncs, and preserves saved financial data and edits.
- A webhook sync runs within the request (up to the hosting time limit).
  Failures return a retryable response; manual Sync can recover from the last
  committed cursor. A durable job queue can be added if history volumes or
  hosting time limits require it.

## Next independent features

1. Investment connections: Robinhood brokerage/Roth where supported; holdings,
   trades, cash movements, and daily balance snapshots.
2. Savings and contributions: HYSA/Roth/brokerage inflows, withdrawals,
   cross-account transfers, interest, dividends, and provider matches.
3. Performance: contribution-adjusted account changes, holding values, and
   clearly labeled return calculations with data-coverage limits.
4. Transaction splits and reimbursements; custom tags.
5. Trip suggestions and trip budgets.
6. Transfer matching/reconciliation, including CSV-to-bank-feed migration.
7. Currency conversion with original amounts and dated FX rates.

Keep each feature as a reviewable change. No Git commands are part of this
workflow; commits and pushes are performed by the user.

## Verification

`npm run test:plaid` runs offline normalization, pagination, and signed-webhook
tests (Node 22.18+ or 24+). `npx tsc --noEmit` checks types.
`npm run test:plaid:db` creates and destroys a local PostgreSQL database and
tests atomic cursor writes, update/removal behavior, override preservation,
owner isolation, client privilege restrictions, and disconnect. It never
connects to your Supabase database. Set `PLAID_TEST_PG_BIN` if PostgreSQL's
binaries are installed somewhere other than Homebrew's PostgreSQL 16 path.

References: [Plaid Quickstart](https://plaid.com/docs/quickstart/),
[Transactions](https://plaid.com/docs/transactions/),
[OAuth](https://plaid.com/docs/link/oauth/),
[Webhook verification](https://plaid.com/docs/api/webhooks/webhook-verification/).
