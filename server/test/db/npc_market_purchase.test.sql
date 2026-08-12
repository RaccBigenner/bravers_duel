begin;

-- Supabase CLI 2.111.0がpgTAPをextensions schemaへ用意してから実行する。
set local search_path = extensions, public;
select plan(20);

-- schema / RLS / ACL (1-9)
select has_table('public', 'npc_market_account_oracle_guard', 'account×oracle guard table exists');
select has_table('public', 'npc_market_order', 'npc_market_order table exists');
select col_is_pk('public', 'npc_market_order', 'reference_id', 'npc_market_order keyed by reference_id');
select fk_ok('public', 'npc_market_order', 'account_id', 'public', 'account', 'account_id', 'order belongs to account');
select fk_ok('public', 'npc_market_order', 'instance_id', 'public', 'card_instance', 'instance_id', 'order references the purchased instance');
select ok((select relrowsecurity from pg_class where oid = 'public.npc_market_order'::regclass), 'npc_market_order RLS enabled');
select policies_are('public', 'npc_market_order', array[]::name[], 'npc_market_order has no Data API policy');
select table_privs_are('public', 'npc_market_order', 'anon', array[]::name[], 'anon cannot access npc_market_order');
select table_privs_are('public', 'npc_market_order', 'authenticated', array[]::name[], 'authenticated cannot access npc_market_order');

-- fixtures: 1アカウント、walletはtriggerで自動発行される。SYSTEM_SHOP在庫は
-- issue_card_instanceへ直接SYSTEM_SHOP/SYSTEM_STOCKで発行し、OLG-208の売却成立後と同じ形にする。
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
from (values ('e0000000-0000-4000-8000-000000000011'::uuid)) as fixture_accounts(account_id);
insert into auth.users (id, is_anonymous, raw_user_meta_data)
select account_id, true, jsonb_build_object(
  'guest_bootstrap_attempt_id',
    ('90000000-0000-4000-8000-' || substr(md5(account_id::text || ':attempt'), 1, 12))::uuid,
  'guest_bootstrap_claim_id',
    ('91000000-0000-4000-8000-' || substr(md5(account_id::text || ':claim'), 1, 12))::uuid
)
from (values ('e0000000-0000-4000-8000-000000000011'::uuid)) as fixture_accounts(account_id);

select public.issue_card_instance(
  'f0000000-0000-4000-8000-000000000011'::uuid, '1-A030-C', 'SYSTEM_SHOP',
  null, 'SYSTEM_STOCK', 'STANDARD',
  'PLAYER_SALE', 'seed-11', 'SYSTEM', 'NPC_BUYBACK_STOCK', 'NPC_BUYBACK', 'seed-11'
);
select public.issue_card_instance(
  'f0000000-0000-4000-8000-000000000012'::uuid, '1-A030-C', 'SYSTEM_SHOP',
  null, 'SYSTEM_STOCK', 'STANDARD',
  'PLAYER_SALE', 'seed-12', 'SYSTEM', 'NPC_BUYBACK_STOCK', 'NPC_BUYBACK', 'seed-12'
);

-- 購入前にBPを付与しておく(seed用の直接付与)
select public.record_bp_transaction(
  'e0000000-0000-4000-8000-000000000011'::uuid, 1000, 'SEED_FOR_TEST', 'SEED', 'seed-wallet-1', 'seed-wallet-1'
);

-- buy_card_instance_from_npc: 初回成立 (10-13)
select is(
  (
    select public.buy_card_instance_from_npc(
      'e0000000-0000-4000-8000-000000000011'::uuid, '1-A030-C', '1-A030', 15,
      'buy:acct1:idem-1', 'buy-idem-1', 7, 5
    ) ->> 'state'
  ),
  'settled',
  'first purchase of in-stock printing settles'
);
select is(
  (select current_owner_type from public.card_instance where instance_id = 'f0000000-0000-4000-8000-000000000011'::uuid),
  'ACCOUNT',
  'purchased instance moves to the buyer account'
);
select is(
  (select state from public.card_instance where instance_id = 'f0000000-0000-4000-8000-000000000011'::uuid),
  'AVAILABLE',
  'purchased instance becomes AVAILABLE'
);
select is(
  (select balance from public.bp_wallet where account_id = 'e0000000-0000-4000-8000-000000000011'::uuid),
  985::bigint,
  'buyer wallet is debited the sale price'
);

-- 同じreference_idの再送はreplay、二重に個体を動かさない・BPを二重に引かない (14-15)
select is(
  (
    select public.buy_card_instance_from_npc(
      'e0000000-0000-4000-8000-000000000011'::uuid, '1-A030-C', '1-A030', 15,
      'buy:acct1:idem-1', 'buy-idem-1', 7, 5
    ) ->> 'state'
  ),
  'replay',
  'resend of the same reference_id replays without re-purchasing'
);
select is(
  (select balance from public.bp_wallet where account_id = 'e0000000-0000-4000-8000-000000000011'::uuid),
  985::bigint,
  'replay does not debit BP a second time'
);

-- 在庫を使い切ったら次のprintingId購入はno_stock (16)
select public.buy_card_instance_from_npc(
  'e0000000-0000-4000-8000-000000000011'::uuid, '1-A030-C', '1-A030', 15,
  'buy:acct1:idem-2', 'buy-idem-2', 7, 5
);
select is(
  (
    select public.buy_card_instance_from_npc(
      'e0000000-0000-4000-8000-000000000011'::uuid, '1-A030-C', '1-A030', 15,
      'buy:acct1:idem-3', 'buy-idem-3', 7, 5
    ) ->> 'state'
  ),
  'no_stock',
  'a third purchase with only 2 seeded instances is rejected as out of stock'
);

-- 7日窓の買い占め上限: capを0にすると即座に拒否される (17)
select public.issue_card_instance(
  'f0000000-0000-4000-8000-000000000013'::uuid, '1-A030-C', 'SYSTEM_SHOP',
  null, 'SYSTEM_STOCK', 'STANDARD',
  'PLAYER_SALE', 'seed-13', 'SYSTEM', 'NPC_BUYBACK_STOCK', 'NPC_BUYBACK', 'seed-13'
);
select is(
  (
    select public.buy_card_instance_from_npc(
      'e0000000-0000-4000-8000-000000000011'::uuid, '1-A030-C', '1-A030', 15,
      'buy:acct1:idem-4', 'buy-idem-4', 7, 0
    ) ->> 'state'
  ),
  'account_oracle_purchase_cap_exceeded',
  'a rolling-window cap of 0 additional purchases rejects the buy'
);

-- 残高不足は insufficient_balance (18)
select public.issue_card_instance(
  'f0000000-0000-4000-8000-000000000014'::uuid, '1-A007-SSR', 'SYSTEM_SHOP',
  null, 'SYSTEM_STOCK', 'STANDARD',
  'PLAYER_SALE', 'seed-14', 'SYSTEM', 'NPC_BUYBACK_STOCK', 'NPC_BUYBACK', 'seed-14'
);
select is(
  (
    select public.buy_card_instance_from_npc(
      'e0000000-0000-4000-8000-000000000011'::uuid, '1-A007-SSR', '1-A007', 100000,
      'buy:acct1:idem-5', 'buy-idem-5', 7, 5
    ) ->> 'state'
  ),
  'insufficient_balance',
  'a price above the wallet balance is rejected without moving the instance'
);

-- 入力検証 (19-20)
select throws_ok(
  $$ select public.buy_card_instance_from_npc(
    'e0000000-0000-4000-8000-000000000011'::uuid, 'not-a-printing-id', '1-A030', 15,
    'buy:acct1:bad-1', 'buy-bad-1', 7, 5
  ) $$,
  '22023',
  'NPC_MARKET_PURCHASE_INPUT_INVALID',
  'malformed printing_id is rejected before any row is written'
);
select throws_ok(
  $$ select public.buy_card_instance_from_npc(
    'e0000000-0000-4000-8000-000000000011'::uuid, '1-A030-C', '1-A030', 0,
    'buy:acct1:bad-2', 'buy-bad-2', 7, 5
  ) $$,
  '22023',
  'NPC_MARKET_PURCHASE_INPUT_INVALID',
  'non-positive price_bp is rejected'
);

select * from finish();
rollback;
