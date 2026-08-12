begin;

-- Supabase CLI 2.111.0がpgTAPをextensions schemaへ用意してから実行する。
set local search_path = extensions, public;
select plan(6);

-- ACL: service_roleだけがData API経由でこのRPCを呼べる (1-3)
select function_privs_are(
  'public', 'list_npc_stock_instances', array['text']::name[], 'anon',
  array[]::name[], 'anon cannot list NPC stock instances'
);
select function_privs_are(
  'public', 'list_npc_stock_instances', array['text']::name[], 'authenticated',
  array[]::name[], 'authenticated cannot list NPC stock instances'
);
select function_privs_are(
  'public', 'list_npc_stock_instances', array['text']::name[], 'service_role',
  array['EXECUTE']::name[], 'service role can list NPC stock instances through RPC'
);

-- fixtures: AVAILABLE個体の除外を確認するためのaccount(walletはtriggerで自動発行される)
insert into auth.users (id, is_anonymous) values
  ('e0000000-0000-4000-8000-000000000041'::uuid, true);

-- 準備: 同じprintingIdでSELLABLE 2件・ARCHIVE 1件、別printingIdで1件、別状態(AVAILABLE)で1件発行する。
select public.issue_card_instance(
  'f0000000-0000-4000-8000-000000000031'::uuid, '1-A030-C', 'SYSTEM_SHOP',
  null, 'SYSTEM_STOCK', 'STANDARD',
  'SYSTEM_SEED', 'listing-seed-1', 'SYSTEM', 'SYSTEM_SEED', 'SYSTEM_SEED_BATCH', 'listing-seed-1'
);
select public.issue_card_instance(
  'f0000000-0000-4000-8000-000000000032'::uuid, '1-A030-C', 'SYSTEM_SHOP',
  null, 'SYSTEM_STOCK', 'STANDARD',
  'SYSTEM_SEED', 'listing-seed-2', 'SYSTEM', 'SYSTEM_SEED', 'SYSTEM_SEED_BATCH', 'listing-seed-2'
);
select public.issue_card_instance(
  'f0000000-0000-4000-8000-000000000033'::uuid, '1-A030-C', 'SYSTEM_SHOP',
  null, 'SYSTEM_STOCK_ARCHIVE', 'STANDARD',
  'SYSTEM_SEED', 'listing-seed-3', 'SYSTEM', 'SYSTEM_SEED', 'SYSTEM_SEED_BATCH', 'listing-seed-3'
);
select public.issue_card_instance(
  'f0000000-0000-4000-8000-000000000034'::uuid, '1-A031-C', 'SYSTEM_SHOP',
  null, 'SYSTEM_STOCK', 'STANDARD',
  'SYSTEM_SEED', 'listing-seed-4', 'SYSTEM', 'SYSTEM_SEED', 'SYSTEM_SEED_BATCH', 'listing-seed-4'
);
select public.issue_card_instance(
  'f0000000-0000-4000-8000-000000000035'::uuid, '1-A030-C', 'ACCOUNT',
  'e0000000-0000-4000-8000-000000000041'::uuid, 'AVAILABLE', 'STANDARD',
  'STARTER', 'listing-seed-5', 'SYSTEM', 'STARTER_CLAIM', 'FREE_STARTER_CLAIM', 'listing-seed-5'
);

-- 対象printingIdのSYSTEM_STOCK/SYSTEM_STOCK_ARCHIVEだけを返す(他printingId・他stateは含めない) (4)
select is(
  (
    select count(*)::int from public.list_npc_stock_instances('1-A030-C')
  ),
  3,
  'only the 3 SYSTEM_SHOP-owned SYSTEM_STOCK/SYSTEM_STOCK_ARCHIVE rows for this printingId are returned'
);

-- state別の内訳が合う (5)
select is(
  (
    select count(*)::int from public.list_npc_stock_instances('1-A030-C')
    where state = 'SYSTEM_STOCK'
  ),
  2,
  '2 sellable rows are returned'
);

-- 別printingIdのrestrict、AVAILABLE個体の除外を確認する (6)
select is(
  (
    select array_agg(instance_id order by instance_id)
    from public.list_npc_stock_instances('1-A030-C')
  ),
  array[
    'f0000000-0000-4000-8000-000000000031'::uuid,
    'f0000000-0000-4000-8000-000000000032'::uuid,
    'f0000000-0000-4000-8000-000000000033'::uuid
  ],
  'the other printingId instance and the ACCOUNT-owned AVAILABLE instance are excluded'
);

select * from finish();
rollback;
