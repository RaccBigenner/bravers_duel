begin;

-- Supabase CLI 2.111.0がpgTAPをextensions schemaへ用意してから実行する。
set local search_path = extensions, public;
select plan(49);

-- schema / RLS / ACL (1-24)
select has_table('public', 'card_instance', 'card instance table exists');
select has_table('public', 'ownership_event', 'ownership event table exists');
select has_table('public', 'bp_wallet', 'bp wallet table exists');
select has_table('public', 'bp_ledger', 'bp ledger table exists');
select col_is_pk('public', 'card_instance', 'instance_id', 'instance_id is primary key');
select col_is_pk('public', 'ownership_event', 'event_id', 'event_id is primary key');
select col_is_pk('public', 'bp_wallet', 'account_id', 'account_id is primary key');
select col_is_pk('public', 'bp_ledger', 'transaction_id', 'transaction_id is primary key');
select fk_ok('public', 'ownership_event', 'instance_id', 'public', 'card_instance', 'instance_id', 'event belongs to instance');
select fk_ok('public', 'bp_wallet', 'account_id', 'public', 'account', 'account_id', 'wallet belongs to account');
select fk_ok('public', 'bp_ledger', 'account_id', 'public', 'account', 'account_id', 'ledger row belongs to account');
select ok((select relrowsecurity from pg_class where oid = 'public.card_instance'::regclass), 'card_instance RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.ownership_event'::regclass), 'ownership_event RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.bp_wallet'::regclass), 'bp_wallet RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.bp_ledger'::regclass), 'bp_ledger RLS enabled');
select policies_are('public', 'card_instance', array[]::name[], 'card_instance has no Data API policy');
select policies_are('public', 'ownership_event', array[]::name[], 'ownership_event has no Data API policy');
select table_privs_are('public', 'card_instance', 'anon', array[]::name[], 'anon cannot access card_instance');
select table_privs_are('public', 'card_instance', 'authenticated', array[]::name[], 'authenticated cannot access card_instance');
select table_privs_are('public', 'card_instance', 'service_role', array['SELECT']::name[], 'service_role can only read card_instance');
select table_privs_are('public', 'bp_ledger', 'anon', array[]::name[], 'anon cannot access bp_ledger');
select table_privs_are('public', 'bp_ledger', 'authenticated', array[]::name[], 'authenticated cannot access bp_ledger');
select table_privs_are('public', 'bp_ledger', 'service_role', array['SELECT']::name[], 'service_role can only read bp_ledger');
select has_trigger('public', 'account', 'on_account_created_create_bp_wallet', 'account trigger creates a wallet row');

-- fixtures: 2つのgame accountを作る。account/walletはtriggerで自動発行される。
-- OLG-111のguest bootstrap trigger(on_auth_user_created_link_guest_bootstrap)は
-- is_anonymous=trueのauth.users insertにCLAIMED状態のguest_bootstrap_attempt照合を要求する。
-- このfixtureはそのtriggerの検証対象ではないため、account_idから決定論的に導出した
-- attempt_id/claim_idでCLAIMED行を用意し、raw_user_meta_dataへ載せて満たす。
insert into public.guest_bootstrap_attempt (
  attempt_id, bootstrap_digest, digest_key_version, session_derivation_key_version,
  attempt_state, claim_id, claim_lease_until, expires_at
)
select
  ('90000000-0000-4000-8000-' || substr(md5(account_id::text || ':attempt'), 1, 12))::uuid,
  sha256(('bootstrap:' || account_id::text)::bytea),
  1, 1, 'CLAIMED',
  ('91000000-0000-4000-8000-' || substr(md5(account_id::text || ':claim'), 1, 12))::uuid,
  now() + interval '10 minutes', now() + interval '10 minutes'
from (values ('a0000000-0000-4000-8000-000000000001'::uuid), ('a0000000-0000-4000-8000-000000000002'::uuid)) as fixture_accounts(account_id);
insert into auth.users (id, is_anonymous, raw_user_meta_data)
select account_id, true, jsonb_build_object(
  'guest_bootstrap_attempt_id',
    ('90000000-0000-4000-8000-' || substr(md5(account_id::text || ':attempt'), 1, 12))::uuid,
  'guest_bootstrap_claim_id',
    ('91000000-0000-4000-8000-' || substr(md5(account_id::text || ':claim'), 1, 12))::uuid
)
from (values ('a0000000-0000-4000-8000-000000000001'::uuid), ('a0000000-0000-4000-8000-000000000002'::uuid)) as fixture_accounts(account_id);

select is(
  (select balance from public.bp_wallet where account_id = 'a0000000-0000-4000-8000-000000000001'::uuid),
  0::bigint,
  'wallet backfills to zero balance on account creation'
);

-- issue_card_instance: 初回発行・厳密一致replay・不一致conflict (26-31)
select lives_ok(
  $$ select public.issue_card_instance(
    'b0000000-0000-4000-8000-000000000001'::uuid, '1-A001-LSR', 'ACCOUNT',
    'a0000000-0000-4000-8000-000000000001'::uuid, 'AVAILABLE', 'STANDARD',
    'STARTER', 'starter-order-1', 'SYSTEM', 'STARTER_GRANT', 'STARTER_ORDER', 'starter-order-1'
  ) $$,
  'first issue succeeds'
);
select is(
  (select current_owner_account_id from public.card_instance where instance_id = 'b0000000-0000-4000-8000-000000000001'::uuid),
  'a0000000-0000-4000-8000-000000000001'::uuid,
  'issued instance projects the granted owner'
);
select is(
  (
    select public.issue_card_instance(
      'b0000000-0000-4000-8000-000000000001'::uuid, '1-A001-LSR', 'ACCOUNT',
      'a0000000-0000-4000-8000-000000000001'::uuid, 'AVAILABLE', 'STANDARD',
      'STARTER', 'starter-order-1', 'SYSTEM', 'STARTER_GRANT', 'STARTER_ORDER', 'starter-order-1'
    ) ->> 'state'
  ),
  'replay',
  'identical resend replays instead of re-issuing'
);
select throws_ok(
  $$ select public.issue_card_instance(
    'b0000000-0000-4000-8000-000000000001'::uuid, '1-A002-LSR', 'ACCOUNT',
    'a0000000-0000-4000-8000-000000000001'::uuid, 'AVAILABLE', 'STANDARD',
    'STARTER', 'starter-order-1', 'SYSTEM', 'STARTER_GRANT', 'STARTER_ORDER', 'starter-order-1'
  ) $$,
  '22023',
  'CARD_INSTANCE_ISSUE_CONFLICT',
  'same instance_id with a different printing_id is fail-closed conflict'
);
select throws_ok(
  $$ select public.issue_card_instance(
    'b0000000-0000-4000-8000-000000000009'::uuid, 'not-a-printing-id', 'ACCOUNT',
    'a0000000-0000-4000-8000-000000000001'::uuid, 'AVAILABLE', 'STANDARD',
    'STARTER', 'starter-order-9', 'SYSTEM', 'STARTER_GRANT', 'STARTER_ORDER', 'starter-order-9'
  ) $$,
  '22023',
  'CARD_INSTANCE_ISSUE_INPUT_INVALID',
  'malformed printing_id is rejected before any row is written'
);
select is(
  (select count(*)::int from public.card_instance where instance_id = 'b0000000-0000-4000-8000-000000000009'::uuid),
  0,
  'rejected issue leaves no orphan instance row'
);

-- transfer_card_instance: 成功・replay・state_mismatch (32-38)
select is(
  (
    select public.transfer_card_instance(
      'b0000000-0000-4000-8000-000000000001'::uuid, 'ACCOUNT', 'a0000000-0000-4000-8000-000000000001'::uuid,
      'AVAILABLE', 'SYSTEM_SHOP', null, 'SYSTEM_STOCK',
      'ACCOUNT', 'NPC_SELL', 'SINGLE_MARKET_ORDER', 'order-1'
    ) ->> 'state'
  ),
  'transferred',
  'sell to the NPC shop transfers ownership and state together'
);
select is(
  (select current_owner_type from public.card_instance where instance_id = 'b0000000-0000-4000-8000-000000000001'::uuid),
  'SYSTEM_SHOP',
  'sold instance projects to the system shop owner'
);
select is(
  (select version from public.card_instance where instance_id = 'b0000000-0000-4000-8000-000000000001'::uuid),
  2::bigint,
  'transfer increments the optimistic-concurrency version'
);
select is(
  (
    select public.transfer_card_instance(
      'b0000000-0000-4000-8000-000000000001'::uuid, 'ACCOUNT', 'a0000000-0000-4000-8000-000000000001'::uuid,
      'AVAILABLE', 'SYSTEM_SHOP', null, 'SYSTEM_STOCK',
      'ACCOUNT', 'NPC_SELL', 'SINGLE_MARKET_ORDER', 'order-1'
    ) ->> 'state'
  ),
  'replay',
  'resending the same order reference replays without moving the instance again'
);
select is(
  (
    select public.transfer_card_instance(
      'b0000000-0000-4000-8000-000000000001'::uuid, 'ACCOUNT', 'a0000000-0000-4000-8000-000000000001'::uuid,
      'AVAILABLE', 'SYSTEM_SHOP', null, 'SYSTEM_STOCK',
      'ACCOUNT', 'NPC_SELL', 'SINGLE_MARKET_ORDER', 'order-2'
    ) ->> 'state'
  ),
  'state_mismatch',
  'expected AVAILABLE no longer matches the now-SYSTEM_STOCK instance, so nothing applies'
);
select is(
  (select version from public.card_instance where instance_id = 'b0000000-0000-4000-8000-000000000001'::uuid),
  2::bigint,
  'a rejected state_mismatch attempt does not bump the version'
);
select is(
  (select count(*)::int from public.ownership_event where instance_id = 'b0000000-0000-4000-8000-000000000001'::uuid),
  2,
  'genesis + one real transfer event recorded; the mismatch produced no event'
);
select is(
  (
    select event.previous_hash = genesis.event_hash
    from public.ownership_event as event, public.ownership_event as genesis
    where event.instance_id = 'b0000000-0000-4000-8000-000000000001'::uuid
      and genesis.instance_id = event.instance_id
      and event.from_owner_type = 'ACCOUNT'
      and genesis.from_owner_type = 'NONE'
  ),
  true,
  'the transfer event chains from the genesis event hash'
);

-- record_bp_transaction: 入金・出金・不足・冪等 (39-48)
select is(
  (
    select public.record_bp_transaction(
      'a0000000-0000-4000-8000-000000000002'::uuid, 18, 'MATCH_COMPLETE', 'MATCH', 'match-1', 'bp-match-1-credit'
    ) ->> 'balance_after'
  ),
  '18',
  'first credit lands on top of the zero starting balance'
);
select is(
  (
    select public.record_bp_transaction(
      'a0000000-0000-4000-8000-000000000002'::uuid, 18, 'MATCH_COMPLETE', 'MATCH', 'match-1', 'bp-match-1-credit'
    ) ->> 'state'
  ),
  'replay',
  'resending the same idempotency_key replays the original result'
);
select throws_ok(
  $$ select public.record_bp_transaction(
    'a0000000-0000-4000-8000-000000000002'::uuid, 6, 'MATCH_COMPLETE', 'MATCH', 'match-1', 'bp-match-1-credit'
  ) $$,
  '22023',
  'BP_LEDGER_CONFLICT',
  'reusing the idempotency_key with a different delta is fail-closed conflict'
);
select is(
  (select balance from public.bp_wallet where account_id = 'a0000000-0000-4000-8000-000000000002'::uuid),
  18::bigint,
  'wallet balance still reflects only the one accepted credit'
);
select is(
  (
    select public.record_bp_transaction(
      'a0000000-0000-4000-8000-000000000002'::uuid, -150, 'NPC_PURCHASE', 'SINGLE_MARKET_ORDER', 'order-3', 'bp-order-3-debit'
    ) ->> 'state'
  ),
  'insufficient_balance',
  'a debit larger than the balance is rejected without applying a partial charge'
);
select is(
  (select balance from public.bp_wallet where account_id = 'a0000000-0000-4000-8000-000000000002'::uuid),
  18::bigint,
  'balance is unchanged after a rejected insufficient-balance debit'
);
select is(
  (select count(*)::int from public.bp_ledger where account_id = 'a0000000-0000-4000-8000-000000000002'::uuid),
  1,
  'the rejected debit left no ledger row behind'
);
select is(
  (
    select public.record_bp_transaction(
      'a0000000-0000-4000-8000-000000000002'::uuid, -18, 'NPC_PURCHASE', 'SINGLE_MARKET_ORDER', 'order-4', 'bp-order-4-debit'
    ) ->> 'balance_after'
  ),
  '0',
  'a debit that exactly spends the balance is allowed down to zero'
);
select throws_ok(
  $$ select public.record_bp_transaction(
    'a0000000-0000-4000-8000-000000000002'::uuid, 0, 'MATCH_COMPLETE', 'MATCH', 'match-2', 'bp-match-2-credit'
  ) $$,
  '22023',
  'BP_LEDGER_INPUT_INVALID',
  'a zero delta is rejected before touching the wallet'
);
select is(
  (select balance_after from public.bp_ledger where idempotency_key = 'bp-order-4-debit'),
  0::bigint,
  'the ledger row for the final debit records the exact resulting balance'
);

select * from finish();
rollback;
