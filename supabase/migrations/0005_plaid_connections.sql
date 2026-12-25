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
