-- Run only in the disposable local database created by test-plaid-db.sh.
begin;
insert into auth.users(id) values
 ('11111111-1111-4111-8111-111111111111'),
 ('22222222-2222-4222-8222-222222222222');
set role service_role;

select public.register_plaid_item(
 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '11111111-1111-4111-8111-111111111111',
 'test-item', 'sandbox', 'test-bank', 'Test Bank', 'test-encrypted-token');
select public.register_plaid_item(
 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '22222222-2222-4222-8222-222222222222',
 'other-item', 'sandbox', 'test-bank', 'Other Bank', 'other-encrypted-token');

do $$
declare
  v_item uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  v_user uuid := '11111111-1111-4111-8111-111111111111';
  v_account uuid := 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  v_accounts jsonb;
  v_updates jsonb;
  v_count int;
begin
  v_accounts := jsonb_build_array(jsonb_build_object(
    'plaid_account_id', 'bank-account', 'account_id', v_account,
    'name', 'Checking', 'account_type', 'checking', 'last_four', '1234',
    'currency', 'USD', 'current_balance', 1234.56, 'balance_currency', 'USD'));
  v_updates := jsonb_build_array(jsonb_build_object(
    'transaction_id', 'txn-1', 'raw', jsonb_build_object('amount', 25),
    'normalized', jsonb_build_object('account_id', v_account,
      'transaction_date', '2026-12-20', 'posting_date', '2026-12-21',
      'raw_description', 'Purchase', 'raw_amount', 25,
      'normalized_spending_amount', 25, 'normalized_type', 'expense', 'include_in_spending', true)));
  perform public.apply_plaid_sync(v_item, null, 'cursor-1', v_accounts, v_updates, '[]');
  insert into public.transaction_overrides(user_id, fingerprint, notes)
    values(v_user, 'plaid:' || v_item || ':txn-1', 'Keep my trip note');
  -- Replay and modify a transaction without duplicating or destroying edits.
  perform public.apply_plaid_sync(v_item, 'cursor-1', 'cursor-2', v_accounts,
    jsonb_set(v_updates, '{0,normalized,normalized_spending_amount}', '30'), '[]');
  select count(*) into v_count from public.transactions where user_id = v_user;
  if v_count <> 1 then raise exception 'Repeated sync duplicated a transaction'; end if;
  if (select normalized_spending_amount from public.transactions where user_id = v_user) <> 30 then
    raise exception 'Modified amount was not applied'; end if;
  if (select notes from public.transaction_overrides where user_id = v_user) <> 'Keep my trip note' then
    raise exception 'Sync overwrote manual edits'; end if;

  begin
    perform public.apply_plaid_sync(v_item, 'cursor-1', 'stale-cursor', v_accounts, '[]', '["txn-1"]');
    raise exception 'A stale cursor was accepted';
  exception when serialization_failure then null;
  end;
  if (select cursor from public.plaid_items where id = v_item) <> 'cursor-2' then
    raise exception 'Stale sync changed the cursor'; end if;
  if (select count(*) from public.transactions where user_id = v_user) <> 1 then
    raise exception 'Stale sync removed data'; end if;

  -- A bad account reference must roll back BOTH raw rows and the cursor.
  begin
    perform public.apply_plaid_sync(v_item, 'cursor-2', 'bad-cursor', v_accounts,
      jsonb_set(v_updates, '{0,normalized,account_id}', '"dddddddd-dddd-4ddd-8ddd-dddddddddddd"'), '[]');
    raise exception 'Unexpected success' using errcode = 'P0002';
  exception when raise_exception then null;
  end;
  if (select cursor from public.plaid_items where id = v_item) <> 'cursor-2' then
    raise exception 'Failed update advanced the cursor'; end if;

  perform public.apply_plaid_sync(v_item, 'cursor-2', 'cursor-3', v_accounts, '[]', '["txn-1"]');
  if exists(select 1 from public.transactions where user_id = v_user) then
    raise exception 'Removed transaction still contributes to spending'; end if;
  if not exists(select 1 from public.plaid_transactions where item_id = v_item and is_removed) then
    raise exception 'Removed source data was not retained'; end if;
  if not exists(select 1 from public.transaction_overrides where user_id = v_user) then
    raise exception 'Removal destroyed manual overrides'; end if;

  -- Pending raw data is retained without a reportable transaction.
  perform public.apply_plaid_sync(v_item, 'cursor-3', 'cursor-4', v_accounts,
    '[{"transaction_id":"pending-1","raw":{"pending":true},"excluded_reason":"pending","normalized":null}]', '[]');
  if exists(select 1 from public.transactions where user_id = v_user) then
    raise exception 'Pending source appeared as posted spending'; end if;
end;
$$;

reset role;
set role authenticated;
set request.jwt.claim.sub = '11111111-1111-4111-8111-111111111111';
do $$
begin
  if (select count(*) from public.plaid_items) <> 1 then raise exception 'RLS leaked another user connection'; end if;
  if has_table_privilege(current_user, 'public.plaid_credentials', 'SELECT') then
    raise exception 'Client can read bank access tokens'; end if;
  if has_table_privilege(current_user, 'public.plaid_items', 'UPDATE') then
    raise exception 'Client can update connection ownership'; end if;
  if has_function_privilege(current_user, 'public.apply_plaid_sync(uuid,text,text,jsonb,jsonb,jsonb)', 'EXECUTE') then
    raise exception 'Client can execute privileged sync'; end if;
end;
$$;
reset role;
set role service_role;
select public.disconnect_plaid_item('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
do $$
begin
  if exists(select 1 from public.plaid_credentials where item_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') then
    raise exception 'Disconnect did not discard the token'; end if;
  if (select count(*) from public.accounts) <> 1 then raise exception 'Disconnect deleted an account'; end if;
  if (select count(*) from public.transaction_overrides) <> 1 then raise exception 'Disconnect deleted manual edits'; end if;
end;
$$;
rollback;
