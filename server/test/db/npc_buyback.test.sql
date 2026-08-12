begin;

-- Supabase CLI 2.111.0がpgTAPをextensions schemaへ用意してから実行する。
set local search_path = extensions, public;
select plan(28);

-- schema / RLS / ACL (1-14)
select has_table('public', 'npc_buyback_global_guard', 'global guard table exists');
select has_table('public', 'npc_buyback_account_guard', 'account guard table exists');
select has_table('public', 'npc_buyback_order', 'npc_buyback_order table exists');
select col_is_pk('public', 'npc_buyback_account_guard', 'account_id', 'account guard keyed by account_id');
select col_is_pk('public', 'npc_buyback_order', 'reference_id', 'npc_buyback_order keyed by reference_id');
select fk_ok('public', 'npc_buyback_order', 'account_id', 'public', 'account', 'account_id', 'order belongs to account');
select fk_ok('public', 'npc_buyback_order', 'instance_id', 'public', 'card_instance', 'instance_id', 'order references the sold instance');
select ok((select relrowsecurity from pg_class where oid = 'public.npc_buyback_order'::regclass), 'npc_buyback_order RLS enabled');
select policies_are('public', 'npc_buyback_order', array[]::name[], 'npc_buyback_order has no Data API policy');
select table_privs_are('public', 'npc_buyback_order', 'anon', array[]::name[], 'anon cannot access npc_buyback_order');
select table_privs_are('public', 'npc_buyback_order', 'authenticated', array[]::name[], 'authenticated cannot access npc_buyback_order');
select table_privs_are('public', 'npc_buyback_order', 'service_role', array['SELECT']::name[], 'service_role can only read npc_buyback_order');
select is((select id from public.npc_buyback_global_guard), true, 'global guard singleton row is pre-seeded');
select ok(
  (select relrowsecurity from pg_class where oid = 'public.npc_buyback_account_guard'::regclass),
  'npc_buyback_account_guard RLS enabled'
);

-- fixtures: 2アカウント、それぞれのwalletはtriggerで自動発行される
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
from (values ('e0000000-0000-4000-8000-000000000001'::uuid), ('e0000000-0000-4000-8000-000000000002'::uuid)) as fixture_accounts(account_id);
insert into auth.users (id, is_anonymous, raw_user_meta_data)
select account_id, true, jsonb_build_object(
  'guest_bootstrap_attempt_id',
    ('90000000-0000-4000-8000-' || substr(md5(account_id::text || ':attempt'), 1, 12))::uuid,
  'guest_bootstrap_claim_id',
    ('91000000-0000-4000-8000-' || substr(md5(account_id::text || ':claim'), 1, 12))::uuid
)
from (values ('e0000000-0000-4000-8000-000000000001'::uuid), ('e0000000-0000-4000-8000-000000000002'::uuid)) as fixture_accounts(account_id);

select public.issue_card_instance(
  'f0000000-0000-4000-8000-000000000001'::uuid, '1-A030-C', 'ACCOUNT',
  'e0000000-0000-4000-8000-000000000001'::uuid, 'AVAILABLE', 'STANDARD',
  'BOOSTER_PURCHASE', 'seed-1', 'SYSTEM', 'BOOSTER_PURCHASE_GRANT', 'BOOSTER_ORDER', 'seed-1'
);
-- issue_card_instanceは直接MATCH_LOCKEDへ発行できない(OLG-201のtransferCardInstance
-- AVAILABLE→MATCH_LOCKED配線が未実装のため)。ここではAVAILABLEで発行してから
-- fixtureとしてMATCH_LOCKEDへ直接updateし、sell_card_instance_to_npcが
-- MATCH_LOCKEDを在庫として選ばないことの検証に使う。
select public.issue_card_instance(
  'f0000000-0000-4000-8000-000000000002'::uuid, '1-A030-C', 'ACCOUNT',
  'e0000000-0000-4000-8000-000000000001'::uuid, 'AVAILABLE', 'STANDARD',
  'BOOSTER_PURCHASE', 'seed-2', 'SYSTEM', 'BOOSTER_PURCHASE_GRANT', 'BOOSTER_ORDER', 'seed-2'
);
update public.card_instance set state = 'MATCH_LOCKED'
where instance_id = 'f0000000-0000-4000-8000-000000000002'::uuid;
select public.issue_card_instance(
  'f0000000-0000-4000-8000-000000000003'::uuid, '1-A097-UC', 'ACCOUNT',
  'e0000000-0000-4000-8000-000000000001'::uuid, 'AVAILABLE', 'STANDARD',
  'STARTER_FREE', 'seed-3', 'SYSTEM', 'STARTER_GRANT', 'STARTER_ORDER', 'seed-3'
);

-- sell_card_instance_to_npc: 初回成立 (15-18)
select is(
  (
    select public.sell_card_instance_to_npc(
      'e0000000-0000-4000-8000-000000000001'::uuid, '1-A030-C', '1-A030', 4,
      'sell:acct1:idem-1', 'sell-idem-1', 150, 4, 5250
    ) ->> 'state'
  ),
  'settled',
  'first sale of an owned AVAILABLE instance settles'
);
select is(
  (select state from public.card_instance where instance_id = 'f0000000-0000-4000-8000-000000000001'::uuid),
  'SYSTEM_STOCK',
  'sold instance moves to SYSTEM_SHOP/SYSTEM_STOCK'
);
select is(
  (select current_owner_account_id from public.card_instance where instance_id = 'f0000000-0000-4000-8000-000000000001'::uuid),
  null,
  'sold instance has no account owner'
);
select is(
  (select balance from public.bp_wallet where account_id = 'e0000000-0000-4000-8000-000000000001'::uuid),
  4::bigint,
  'seller wallet is credited the fixed buyback price'
);

-- 同じreference_idの再送はreplay、二重に個体を動かさない・BPを二重付与しない (19-20)
select is(
  (
    select public.sell_card_instance_to_npc(
      'e0000000-0000-4000-8000-000000000001'::uuid, '1-A030-C', '1-A030', 4,
      'sell:acct1:idem-1', 'sell-idem-1', 150, 4, 5250
    ) ->> 'state'
  ),
  'replay',
  'resend of the same reference_id replays without re-selling'
);
select is(
  (select balance from public.bp_wallet where account_id = 'e0000000-0000-4000-8000-000000000001'::uuid),
  4::bigint,
  'replay does not grant BP a second time'
);

-- MATCH_LOCKEDの個体は在庫として選ばれず、残り所持が無ければno_sellable_instance (21)
select is(
  (
    select public.sell_card_instance_to_npc(
      'e0000000-0000-4000-8000-000000000001'::uuid, '1-A030-C', '1-A030', 4,
      'sell:acct1:idem-2', 'sell-idem-2', 150, 4, 5250
    ) ->> 'state'
  ),
  'no_sellable_instance',
  'a MATCH_LOCKED-only remaining instance is not sellable'
);

-- onboarding_bound(obtained_via=STARTER_FREE)の個体は売却不可 (22)
select is(
  (
    select public.sell_card_instance_to_npc(
      'e0000000-0000-4000-8000-000000000001'::uuid, '1-A097-UC', '1-A097', 8,
      'sell:acct1:idem-3', 'sell-idem-3', 150, 4, 5250
    ) ->> 'state'
  ),
  'no_sellable_instance',
  'onboarding_bound (STARTER_FREE) instance is excluded from sellable stock'
);

-- account daily BP cap: 上限を超える2件目は拒否 (23-24)
select public.issue_card_instance(
  'f0000000-0000-4000-8000-000000000004'::uuid, '1-A059-R', 'ACCOUNT',
  'e0000000-0000-4000-8000-000000000002'::uuid, 'AVAILABLE', 'STANDARD',
  'BOOSTER_PURCHASE', 'seed-4', 'SYSTEM', 'BOOSTER_PURCHASE_GRANT', 'BOOSTER_ORDER', 'seed-4'
);
select public.issue_card_instance(
  'f0000000-0000-4000-8000-000000000005'::uuid, '1-A041-SR', 'ACCOUNT',
  'e0000000-0000-4000-8000-000000000002'::uuid, 'AVAILABLE', 'STANDARD',
  'BOOSTER_PURCHASE', 'seed-5', 'SYSTEM', 'BOOSTER_PURCHASE_GRANT', 'BOOSTER_ORDER', 'seed-5'
);
select is(
  (
    select public.sell_card_instance_to_npc(
      'e0000000-0000-4000-8000-000000000002'::uuid, '1-A059-R', '1-A059', 100,
      'sell:acct2:idem-1', 'sell2-idem-1', 150, 4, 5250
    ) ->> 'state'
  ),
  'settled',
  'first 100 BP sale under the 150 BP/day cap settles'
);
select is(
  (
    select public.sell_card_instance_to_npc(
      'e0000000-0000-4000-8000-000000000002'::uuid, '1-A041-SR', '1-A041', 100,
      'sell:acct2:idem-2', 'sell2-idem-2', 150, 4, 5250
    ) ->> 'state'
  ),
  'account_daily_cap_exceeded',
  'a second 100 BP sale the same business day would exceed the 150 BP/day cap'
);

-- 同一oracleId 4個体/日の上限 (25)
select public.issue_card_instance(
  'f0000000-0000-4000-8000-000000000006'::uuid, '1-A030-C', 'ACCOUNT',
  'e0000000-0000-4000-8000-000000000002'::uuid, 'AVAILABLE', 'STANDARD',
  'BOOSTER_PURCHASE', 'seed-6', 'SYSTEM', 'BOOSTER_PURCHASE_GRANT', 'BOOSTER_ORDER', 'seed-6'
);
select is(
  (
    select public.sell_card_instance_to_npc(
      -- account guardをすでに使い切ったaccount1で、oracleId上限(4)を1件で超える設定にして確認する
      'e0000000-0000-4000-8000-000000000001'::uuid, '1-A030-C', '1-A030', 1,
      'sell:acct1:idem-4', 'sell-idem-4', 100000, 0, 5250
    ) ->> 'state'
  ),
  'account_oracle_cap_exceeded',
  'a per-account-per-oracle daily cap of 0 additional instances rejects the sale'
);

-- global daily cap (26)
select is(
  (
    select public.sell_card_instance_to_npc(
      'e0000000-0000-4000-8000-000000000002'::uuid, '1-A030-C', '1-A030', 1,
      'sell:acct2:idem-3', 'sell2-idem-3', 100000, 100, 100
    ) ->> 'state'
  ),
  'global_daily_cap_exceeded',
  'a global daily cap already consumed by other accounts rejects the sale'
);

-- 入力検証 (27-28)
select throws_ok(
  $$ select public.sell_card_instance_to_npc(
    'e0000000-0000-4000-8000-000000000001'::uuid, 'not-a-printing-id', '1-A030', 4,
    'sell:acct1:bad-1', 'sell-bad-1', 150, 4, 5250
  ) $$,
  '22023',
  'NPC_BUYBACK_INPUT_INVALID',
  'malformed printing_id is rejected before any row is written'
);
select throws_ok(
  $$ select public.sell_card_instance_to_npc(
    'e0000000-0000-4000-8000-000000000001'::uuid, '1-A030-C', '1-A030', 0,
    'sell:acct1:bad-2', 'sell-bad-2', 150, 4, 5250
  ) $$,
  '22023',
  'NPC_BUYBACK_INPUT_INVALID',
  'non-positive price_bp is rejected'
);

select * from finish();
rollback;
