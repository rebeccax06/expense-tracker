-- Expense Tracker initial schema
-- Layered model:
--   raw_imports      : immutable original rows (never destroyed)
--   transactions     : normalized, re-derivable (upsert by fingerprint)
--   transaction_overrides : manual user edits, keyed by stable fingerprint
--   reporting        : computed at query time (effective spending)
--
-- Every user-owned table carries user_id and has RLS: user_id = auth.uid().

-- ---------------------------------------------------------------------------
-- Extensions
-- ---------------------------------------------------------------------------
create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------
do $$ begin
  create type account_type as enum ('checking', 'debit_card', 'credit_card', 'savings', 'cash', 'other');
exception when duplicate_object then null; end $$;

do $$ begin
  create type normalized_txn_type as enum ('expense', 'refund', 'transfer', 'income', 'adjustment');
exception when duplicate_object then null; end $$;

do $$ begin
  create type import_strategy as enum ('chase_debit', 'chase_credit', 'robinhood_credit', 'generic');
exception when duplicate_object then null; end $$;

do $$ begin
  create type sign_convention as enum ('negative_is_spending', 'positive_is_spending');
exception when duplicate_object then null; end $$;

do $$ begin
  create type parse_status as enum ('parsed', 'error');
exception when duplicate_object then null; end $$;

do $$ begin
  create type batch_status as enum ('pending', 'committed', 'failed');
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
-- Shared helpers
-- ---------------------------------------------------------------------------
create or replace function set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- profiles (1:1 with auth.users)
-- ---------------------------------------------------------------------------
create table if not exists profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  -- How incoming money on non-credit accounts is treated by default.
  reimbursement_behavior text not null default 'income'
    check (reimbursement_behavior in ('income', 'refund', 'review')),
  theme text not null default 'system' check (theme in ('system', 'light', 'dark')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger profiles_updated_at before update on profiles
  for each row execute function set_updated_at();

-- Create a profile row automatically when a new auth user is created.
create or replace function handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id) values (new.id) on conflict do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function handle_new_user();

-- ---------------------------------------------------------------------------
-- import_formats (reusable templates the user creates)
-- ---------------------------------------------------------------------------
create table if not exists import_formats (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  institution text,
  strategy import_strategy not null default 'generic',
  -- Column names used to auto-detect this format from a file's header row.
  header_signature text[] not null default '{}',
  sign_convention sign_convention not null default 'negative_is_spending',
  -- Flexible config: autopay_patterns[], date_format, type rules, etc.
  config jsonb not null default '{}'::jsonb,
  is_archived boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger import_formats_updated_at before update on import_formats
  for each row execute function set_updated_at();

create index if not exists import_formats_user_idx on import_formats(user_id);

-- One format per name per user; makes default-format seeding idempotent and
-- race-safe (concurrent first-load requests can't create duplicates).
create unique index if not exists import_formats_user_name_uidx
  on import_formats(user_id, name);

-- Column -> normalized-field mapping (the "choose which columns to keep" flow)
create table if not exists import_format_mappings (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  format_id uuid not null references import_formats(id) on delete cascade,
  source_column text not null,
  -- target_field: transaction_date | posting_date | description | merchant |
  --               amount | bank_category | bank_type | ignore
  target_field text not null,
  transform text,
  position int not null default 0,
  created_at timestamptz not null default now()
);

create index if not exists import_format_mappings_format_idx on import_format_mappings(format_id);

-- ---------------------------------------------------------------------------
-- accounts
-- ---------------------------------------------------------------------------
create table if not exists accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  institution text,
  account_type account_type not null default 'other',
  last_four text check (last_four is null or last_four ~ '^[0-9]{3,4}$'),
  currency text not null default 'USD',
  import_format_id uuid references import_formats(id) on delete set null,
  -- Which sign in the raw amount indicates an outgoing purchase for this account.
  purchase_sign sign_convention not null default 'negative_is_spending',
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger accounts_updated_at before update on accounts
  for each row execute function set_updated_at();

create index if not exists accounts_user_idx on accounts(user_id);

-- ---------------------------------------------------------------------------
-- categories
-- ---------------------------------------------------------------------------
create table if not exists categories (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  color text,
  is_archived boolean not null default false,
  created_at timestamptz not null default now()
);

create unique index if not exists categories_user_name_uidx
  on categories(user_id, lower(name));
create index if not exists categories_user_idx on categories(user_id);

-- ---------------------------------------------------------------------------
-- trips
-- ---------------------------------------------------------------------------
create table if not exists trips (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  destination text,
  start_date date,
  end_date date,
  notes text,
  is_archived boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists trips_user_idx on trips(user_id);

-- ---------------------------------------------------------------------------
-- import_batches (one uploaded file)
-- ---------------------------------------------------------------------------
create table if not exists import_batches (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  account_id uuid not null references accounts(id) on delete cascade,
  format_id uuid references import_formats(id) on delete set null,
  filename text not null,
  file_hash text,
  storage_path text,
  status batch_status not null default 'pending',
  total_rows int not null default 0,
  imported_rows int not null default 0,
  skipped_rows int not null default 0,
  created_at timestamptz not null default now()
);

create index if not exists import_batches_user_idx on import_batches(user_id);
create index if not exists import_batches_account_idx on import_batches(account_id);

-- ---------------------------------------------------------------------------
-- raw_imports (immutable source rows)
-- ---------------------------------------------------------------------------
create table if not exists raw_imports (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  batch_id uuid not null references import_batches(id) on delete cascade,
  row_number int not null,
  raw jsonb not null,
  parse_status parse_status not null default 'parsed',
  parse_error text,
  created_at timestamptz not null default now()
);

create index if not exists raw_imports_batch_idx on raw_imports(batch_id);

-- ---------------------------------------------------------------------------
-- transactions (normalized, re-derivable)
-- ---------------------------------------------------------------------------
create table if not exists transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  account_id uuid not null references accounts(id) on delete cascade,
  raw_import_id uuid references raw_imports(id) on delete set null,
  batch_id uuid references import_batches(id) on delete set null,
  -- Stable identity across re-imports; overrides re-attach by this value.
  fingerprint text not null,
  transaction_date date not null,
  posting_date date,
  raw_description text not null,
  merchant text,
  raw_amount numeric(14,2) not null,
  -- + = spending, - = reduces spending. Sign already normalized by the adapter.
  normalized_spending_amount numeric(14,2) not null,
  bank_category text,
  bank_type text,
  normalized_type normalized_txn_type not null default 'expense',
  include_in_spending boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger transactions_updated_at before update on transactions
  for each row execute function set_updated_at();

-- Fingerprint is unique per user (it embeds an occurrence index) enabling
-- idempotent re-imports via upsert.
create unique index if not exists transactions_user_fingerprint_uidx
  on transactions(user_id, fingerprint);
create index if not exists transactions_user_date_idx on transactions(user_id, transaction_date);
create index if not exists transactions_account_idx on transactions(account_id);

-- ---------------------------------------------------------------------------
-- transaction_overrides (manual edits, separate layer)
-- Keyed by fingerprint so re-import/reprocessing never destroys user work.
-- ---------------------------------------------------------------------------
create table if not exists transaction_overrides (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  fingerprint text not null,
  user_category_id uuid references categories(id) on delete set null,
  trip_id uuid references trips(id) on delete set null,
  location text,
  notes text,
  include_override boolean,           -- null = no override
  type_override normalized_txn_type,  -- null = no override
  amount_override numeric(14,2),      -- null = use imported amount; magnitude only
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger transaction_overrides_updated_at before update on transaction_overrides
  for each row execute function set_updated_at();

create unique index if not exists transaction_overrides_user_fingerprint_uidx
  on transaction_overrides(user_id, fingerprint);

-- ---------------------------------------------------------------------------
-- budgets (monthly category budgets)
-- ---------------------------------------------------------------------------
create table if not exists budgets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  category_id uuid not null references categories(id) on delete cascade,
  month date not null,   -- first day of the month
  amount numeric(14,2) not null check (amount >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger budgets_updated_at before update on budgets
  for each row execute function set_updated_at();

create unique index if not exists budgets_user_category_month_uidx
  on budgets(user_id, category_id, month);

-- ---------------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------------
alter table profiles enable row level security;
alter table accounts enable row level security;
alter table import_formats enable row level security;
alter table import_format_mappings enable row level security;
alter table import_batches enable row level security;
alter table raw_imports enable row level security;
alter table transactions enable row level security;
alter table transaction_overrides enable row level security;
alter table categories enable row level security;
alter table trips enable row level security;
alter table budgets enable row level security;

-- profiles: owner-only (id == auth.uid())
create policy "profiles_select_own" on profiles for select using (id = auth.uid());
create policy "profiles_update_own" on profiles for update using (id = auth.uid()) with check (id = auth.uid());
create policy "profiles_insert_own" on profiles for insert with check (id = auth.uid());

-- Generic owner policies for user_id tables.
do $$
declare t text;
begin
  foreach t in array array[
    'accounts','import_formats','import_format_mappings','import_batches',
    'raw_imports','transactions','transaction_overrides','categories','trips','budgets'
  ] loop
    execute format('create policy %I on %I for select using (user_id = auth.uid());', t||'_select_own', t);
    execute format('create policy %I on %I for insert with check (user_id = auth.uid());', t||'_insert_own', t);
    execute format('create policy %I on %I for update using (user_id = auth.uid()) with check (user_id = auth.uid());', t||'_update_own', t);
    execute format('create policy %I on %I for delete using (user_id = auth.uid());', t||'_delete_own', t);
  end loop;
end $$;
-- Private storage bucket for retained import files.
-- Files are stored under a per-user prefix: {user_id}/{batch_id}/{filename}
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'imports',
  'imports',
  false,
  10485760, -- 10 MB
  array[
    'text/csv',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ]
)
on conflict (id) do update
  set file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- RLS on storage.objects: users may only touch files under their own uid prefix.
create policy "imports_select_own"
  on storage.objects for select
  using (bucket_id = 'imports' and (storage.foldername(name))[1] = auth.uid()::text);

create policy "imports_insert_own"
  on storage.objects for insert
  with check (bucket_id = 'imports' and (storage.foldername(name))[1] = auth.uid()::text);

create policy "imports_update_own"
  on storage.objects for update
  using (bucket_id = 'imports' and (storage.foldername(name))[1] = auth.uid()::text);

create policy "imports_delete_own"
  on storage.objects for delete
  using (bucket_id = 'imports' and (storage.foldername(name))[1] = auth.uid()::text);
-- Reporting view: normalized transactions with user overrides applied and the
-- "effective spending" computed. Mirrors src/domain/transactions/normalization.ts
-- (keep both in sync). security_invoker makes the view respect the caller's RLS.
create or replace view transactions_view
with (security_invoker = on)
as
select
  t.id,
  t.user_id,
  t.account_id,
  t.fingerprint,
  t.raw_import_id,
  t.batch_id,
  t.transaction_date,
  t.posting_date,
  t.raw_description,
  t.merchant,
  t.raw_amount,
  t.normalized_spending_amount,
  t.bank_category,
  t.bank_type,
  t.normalized_type,
  t.include_in_spending,
  t.created_at,
  t.updated_at,
  a.name        as account_name,
  a.account_type,
  o.user_category_id,
  o.trip_id,
  o.location,
  o.notes,
  o.type_override,
  o.include_override,
  o.amount_override,
  c.name        as category_name,
  c.color       as category_color,
  tr.name       as trip_name,
  coalesce(o.type_override, t.normalized_type)      as resolved_type,
  coalesce(o.include_override, t.include_in_spending) as resolved_include,
  -- The actual dollar amount to display (signed): money out is positive, money
  -- in (income/refund) is negative. Unlike effective_spending this is never
  -- zeroed, so income and transfers show their real amount. amount_override
  -- (magnitude) wins over the imported amount when present.
  case coalesce(o.type_override, t.normalized_type)
    when 'income'     then -abs(coalesce(o.amount_override, t.normalized_spending_amount))
    when 'refund'     then -abs(coalesce(o.amount_override, t.normalized_spending_amount))
    when 'expense'    then  abs(coalesce(o.amount_override, t.normalized_spending_amount))
    when 'transfer'   then  abs(coalesce(o.amount_override, t.normalized_spending_amount))
    else coalesce(o.amount_override, t.normalized_spending_amount)
  end as display_amount,
  case
    when coalesce(o.include_override, t.include_in_spending) = false then 0
    else
      case coalesce(o.type_override, t.normalized_type)
        when 'transfer' then 0
        when 'income'   then 0
        when 'refund'   then -abs(coalesce(o.amount_override, t.normalized_spending_amount))
        when 'expense'  then  abs(coalesce(o.amount_override, t.normalized_spending_amount))
        else coalesce(o.amount_override, t.normalized_spending_amount)
      end
  end as effective_spending
from transactions t
join accounts a on a.id = t.account_id
left join transaction_overrides o
  on o.user_id = t.user_id and o.fingerprint = t.fingerprint
left join categories c on c.id = o.user_category_id
left join trips tr on tr.id = o.trip_id;

grant select on transactions_view to authenticated;
-- Atomic import commit. Runs in a single transaction (function body), respects
-- RLS (security invoker), and derives the user from auth.uid() rather than
-- trusting client input. Duplicate transactions (by fingerprint) are skipped.
create or replace function commit_import(
  p_account_id uuid,
  p_format_id uuid,
  p_filename text,
  p_file_hash text,
  p_storage_path text,
  p_rows jsonb,
  p_skip_duplicates boolean default true
) returns jsonb
language plpgsql
security invoker
as $$
declare
  v_user uuid := auth.uid();
  v_batch uuid;
  v_row jsonb;
  v_raw_id uuid;
  v_imported int := 0;
  v_skipped int := 0;
  v_total int := coalesce(jsonb_array_length(p_rows), 0);
  v_exists boolean;
begin
  if v_user is null then
    raise exception 'Not authenticated';
  end if;

  -- Ensure the account belongs to the caller (RLS also enforces this).
  if not exists (select 1 from accounts where id = p_account_id and user_id = v_user) then
    raise exception 'Account not found';
  end if;

  insert into import_batches(
    user_id, account_id, format_id, filename, file_hash, storage_path, status, total_rows
  )
  values (v_user, p_account_id, p_format_id, p_filename, p_file_hash, p_storage_path, 'pending', v_total)
  returning id into v_batch;

  for v_row in select * from jsonb_array_elements(p_rows)
  loop
    if p_skip_duplicates then
      select exists(
        select 1 from transactions
        where user_id = v_user and fingerprint = v_row->>'fingerprint'
      ) into v_exists;
      if v_exists then
        v_skipped := v_skipped + 1;
        continue;
      end if;
    end if;

    insert into raw_imports(user_id, batch_id, row_number, raw, parse_status)
    values (
      v_user, v_batch, (v_row->>'row_number')::int,
      coalesce(v_row->'raw', '{}'::jsonb), 'parsed'
    )
    returning id into v_raw_id;

    insert into transactions(
      user_id, account_id, raw_import_id, batch_id, fingerprint,
      transaction_date, posting_date, raw_description, merchant,
      raw_amount, normalized_spending_amount, bank_category, bank_type,
      normalized_type, include_in_spending
    ) values (
      v_user, p_account_id, v_raw_id, v_batch, v_row->>'fingerprint',
      (v_row->>'transaction_date')::date,
      nullif(v_row->>'posting_date', '')::date,
      v_row->>'raw_description',
      nullif(v_row->>'merchant', ''),
      (v_row->>'raw_amount')::numeric,
      (v_row->>'normalized_spending_amount')::numeric,
      nullif(v_row->>'bank_category', ''),
      nullif(v_row->>'bank_type', ''),
      (v_row->>'normalized_type')::normalized_txn_type,
      coalesce((v_row->>'include_in_spending')::boolean, true)
    )
    on conflict (user_id, fingerprint) do nothing;

    if found then
      v_imported := v_imported + 1;
    else
      -- Lost a race / unexpected dup: drop the now-orphan raw row.
      delete from raw_imports where id = v_raw_id;
      v_skipped := v_skipped + 1;
    end if;
  end loop;

  update import_batches
    set status = 'committed', imported_rows = v_imported, skipped_rows = v_skipped
    where id = v_batch;

  return jsonb_build_object(
    'batch_id', v_batch,
    'imported', v_imported,
    'skipped', v_skipped,
    'total', v_total
  );
end;
$$;

grant execute on function commit_import(uuid, uuid, text, text, text, jsonb, boolean) to authenticated;

-- Plaid connections (migration 0005)
-- Increment 1: read-only Plaid bank/card connections and transaction sync.
-- Only trusted backend code can write connection/source data or read tokens.
create table public.plaid_items (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  plaid_item_id text not null unique,
  environment text not null check (environment in ('sandbox', 'production')),
  institution_id text,
  institution_name text not null,
  status text not null default 'connected' check (status in ('connected', 'needs_attention', 'disconnected')),
  cursor text,
  last_synced_at timestamptz,
  error_code text,
  created_at timestamptz not null default now()
);

-- Require update mode for an existing institution instead of importing the
-- same accounts twice through separate active Items.
create unique index plaid_items_active_institution_uidx
  on public.plaid_items(user_id, environment, institution_id)
  where institution_id is not null and status <> 'disconnected';

create table public.plaid_credentials (
  item_id uuid primary key references public.plaid_items(id) on delete cascade,
  encrypted_access_token text not null
);

create table public.plaid_accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  item_id uuid not null references public.plaid_items(id) on delete cascade,
  plaid_account_id text not null,
  account_id uuid not null unique references public.accounts(id) on delete restrict,
  current_balance numeric(18,4),
  available_balance numeric(18,4),
  balance_currency text,
  balance_updated_at timestamptz not null default now(),
  unique(item_id, plaid_account_id)
);

create table public.plaid_transactions (
  item_id uuid not null references public.plaid_items(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  plaid_transaction_id text not null,
  fingerprint text not null,
  raw jsonb not null,
  excluded_reason text check (excluded_reason in ('pending', 'non_usd')),
  is_removed boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key(item_id, plaid_transaction_id)
);

alter table public.plaid_items enable row level security;
alter table public.plaid_credentials enable row level security;
alter table public.plaid_accounts enable row level security;
alter table public.plaid_transactions enable row level security;
revoke all on public.plaid_items, public.plaid_credentials, public.plaid_accounts, public.plaid_transactions from anon, authenticated;
grant select on public.plaid_items, public.plaid_accounts, public.plaid_transactions to authenticated;
grant all on public.plaid_items, public.plaid_credentials, public.plaid_accounts, public.plaid_transactions to service_role;
create policy plaid_items_read_own on public.plaid_items for select to authenticated using (user_id = auth.uid());
create policy plaid_accounts_read_own on public.plaid_accounts for select to authenticated using (user_id = auth.uid());
create policy plaid_transactions_read_own on public.plaid_transactions for select to authenticated using (user_id = auth.uid());
-- Deliberately no client policies or grants on plaid_credentials.

create function public.register_plaid_item(
  p_id uuid, p_user_id uuid, p_plaid_item_id text, p_environment text,
  p_institution_id text, p_institution_name text, p_encrypted_token text
) returns void language plpgsql security invoker set search_path = public as $$
begin
  insert into public.plaid_items(id, user_id, plaid_item_id, environment, institution_id, institution_name)
    values(p_id, p_user_id, p_plaid_item_id, p_environment, p_institution_id, p_institution_name);
  insert into public.plaid_credentials(item_id, encrypted_access_token) values(p_id, p_encrypted_token);
end;
$$;

-- Apply all pages and the cursor in ONE database transaction. Row lock plus
-- expected-cursor comparison prevents concurrent requests overwriting updates.
create function public.apply_plaid_sync(
  p_item_id uuid, p_expected_cursor text, p_next_cursor text,
  p_accounts jsonb, p_upserts jsonb, p_removed jsonb
) returns void language plpgsql security invoker set search_path = public as $$
declare
  v_item public.plaid_items%rowtype;
  v_row jsonb;
  v_tx jsonb;
  v_account uuid;
  v_fingerprint text;
begin
  select * into strict v_item from public.plaid_items where id = p_item_id for update;
  if v_item.status = 'disconnected' then raise exception 'Connection is disconnected'; end if;
  if v_item.cursor is distinct from p_expected_cursor then
    raise exception 'Concurrent sync; retry with current cursor' using errcode = '40001';
  end if;

  for v_row in select value from jsonb_array_elements(p_accounts) loop
    select account_id into v_account from public.plaid_accounts
      where item_id = p_item_id and plaid_account_id = v_row->>'plaid_account_id';
    if v_account is null then
      v_account := (v_row->>'account_id')::uuid;
      insert into public.accounts(id, user_id, name, institution, account_type, last_four, currency, purchase_sign)
        values(v_account, v_item.user_id, v_row->>'name', v_item.institution_name,
          (v_row->>'account_type')::account_type, v_row->>'last_four', v_row->>'currency', 'positive_is_spending');
      insert into public.plaid_accounts(user_id, item_id, plaid_account_id, account_id)
        values(v_item.user_id, p_item_id, v_row->>'plaid_account_id', v_account);
    elsif v_account <> (v_row->>'account_id')::uuid then
      raise exception 'Account mapping changed; retry' using errcode = '40001';
    end if;
    update public.plaid_accounts set
      current_balance = (v_row->>'current_balance')::numeric,
      available_balance = (v_row->>'available_balance')::numeric,
      balance_currency = v_row->>'balance_currency', balance_updated_at = now()
      where item_id = p_item_id and plaid_account_id = v_row->>'plaid_account_id';
  end loop;

  for v_row in select value from jsonb_array_elements(p_upserts) loop
    v_fingerprint := 'plaid:' || p_item_id::text || ':' || (v_row->>'transaction_id');
    insert into public.plaid_transactions(item_id, user_id, plaid_transaction_id, fingerprint, raw, excluded_reason)
      values(p_item_id, v_item.user_id, v_row->>'transaction_id', v_fingerprint, v_row->'raw', v_row->>'excluded_reason')
      on conflict(item_id, plaid_transaction_id) do update set
        raw = excluded.raw, excluded_reason = excluded.excluded_reason, is_removed = false, updated_at = now();
    v_tx := v_row->'normalized';
    if v_tx is null or v_tx = 'null'::jsonb then
      delete from public.transactions where user_id = v_item.user_id and fingerprint = v_fingerprint;
    else
      if not exists(select 1 from public.plaid_accounts where item_id = p_item_id
        and user_id = v_item.user_id and account_id = (v_tx->>'account_id')::uuid) then
        raise exception 'Account does not belong to this connection';
      end if;
      insert into public.transactions(user_id, account_id, fingerprint, transaction_date, posting_date,
        raw_description, merchant, raw_amount, normalized_spending_amount, bank_category, bank_type,
        normalized_type, include_in_spending)
      values(v_item.user_id, (v_tx->>'account_id')::uuid, v_fingerprint, (v_tx->>'transaction_date')::date,
        (v_tx->>'posting_date')::date, v_tx->>'raw_description', v_tx->>'merchant', (v_tx->>'raw_amount')::numeric,
        (v_tx->>'normalized_spending_amount')::numeric, v_tx->>'bank_category', v_tx->>'bank_type',
        (v_tx->>'normalized_type')::normalized_txn_type, (v_tx->>'include_in_spending')::boolean)
      on conflict(user_id, fingerprint) do update set
        transaction_date = excluded.transaction_date, posting_date = excluded.posting_date,
        raw_description = excluded.raw_description, merchant = excluded.merchant,
        raw_amount = excluded.raw_amount, normalized_spending_amount = excluded.normalized_spending_amount,
        bank_category = excluded.bank_category, bank_type = excluded.bank_type,
        normalized_type = excluded.normalized_type, include_in_spending = excluded.include_in_spending;
    end if;
  end loop;

  for v_row in select value from jsonb_array_elements(p_removed) loop
    v_fingerprint := 'plaid:' || p_item_id::text || ':' || (v_row #>> '{}');
    update public.plaid_transactions set is_removed = true, updated_at = now()
      where item_id = p_item_id and plaid_transaction_id = (v_row #>> '{}');
    delete from public.transactions where user_id = v_item.user_id and fingerprint = v_fingerprint;
    -- Manual overrides remain available if the source transaction reappears.
  end loop;

  update public.plaid_items set cursor = p_next_cursor, last_synced_at = now(),
    status = 'connected', error_code = null where id = p_item_id;
end;
$$;

create function public.disconnect_plaid_item(p_item_id uuid) returns void
language plpgsql security invoker set search_path = public as $$
begin
  update public.plaid_items set status = 'disconnected', error_code = null where id = p_item_id;
  delete from public.plaid_credentials where item_id = p_item_id;
  -- Keep accounts, balances, source data, spending, and manual overrides.
end;
$$;

revoke all on function public.register_plaid_item(uuid,uuid,text,text,text,text,text) from public, anon, authenticated;
revoke all on function public.apply_plaid_sync(uuid,text,text,jsonb,jsonb,jsonb) from public, anon, authenticated;
revoke all on function public.disconnect_plaid_item(uuid) from public, anon, authenticated;
grant execute on function public.register_plaid_item(uuid,uuid,text,text,text,text,text) to service_role;
grant execute on function public.apply_plaid_sync(uuid,text,text,jsonb,jsonb,jsonb) to service_role;
grant execute on function public.disconnect_plaid_item(uuid) to service_role;
