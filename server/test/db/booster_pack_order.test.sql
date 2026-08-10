begin;

-- Supabase CLI 2.111.0がpgTAPをextensions schemaへ用意してから実行する。
set local search_path = extensions, public;
select plan(20);

-- schema / RLS / ACL (1-9)
select has_table('public', 'pack_pity_counter', 'pack pity counter table exists');
select col_is_pk('public', 'pack_pity_counter', 'account_id', 'pack_pity_counter.account_id is primary key');
select ok((select relrowsecurity from pg_class where oid = 'public.pack_pity_counter'::regclass), 'pack_pity_counter RLS enabled');
select policies_are('public', 'pack_pity_counter', array[]::name[], 'pack_pity_counter has no Data API policy');
select has_table('public', 'pack_order', 'pack order table exists');
select col_is_pk('public', 'pack_order', 'reference_id', 'pack_order.reference_id is primary key');
select fk_ok('public', 'pack_order', 'account_id', 'public', 'account', 'account_id', 'pack_order belongs to account');
select ok((select relrowsecurity from pg_class where oid = 'public.pack_order'::regclass), 'pack_order RLS enabled');
select policies_are('public', 'pack_order', array[]::name[], 'pack_order has no Data API policy');

-- fixtures
insert into auth.users (id, is_anonymous) values
  ('d0000000-0000-4000-8000-000000000001'::uuid, true),
  ('d0000000-0000-4000-8000-000000000002'::uuid, true);

-- reserve_pack_order: counter 0はNORMAL、初回は新規予約 (10)
select is(
  (
    select public.reserve_pack_order(
      'd0000000-0000-4000-8000-000000000001'::uuid, 'idem-1', 'booster-order:acct1:idem-1',
      'BOOSTER_V1', 1, 10
    ) ->> 'state'
  ),
  'reserved',
  'first reservation with counter 0 is NORMAL and creates a new row'
);

-- 同じidempotency_keyの再送はまだdrawn前ならactive_replay (11)
select is(
  (
    select public.reserve_pack_order(
      'd0000000-0000-4000-8000-000000000001'::uuid, 'idem-1', 'booster-order:acct1:idem-1',
      'BOOSTER_V1', 1, 10
    ) ->> 'state'
  ),
  'active_replay',
  'resend before finalize replays the same reservation without a new draw'
);

-- finalize_pack_order: reserve時点のcounter(0)からのCASが通り、5枚のprintingIdとcounter+1を確定する (12-14)
select is(
  (
    select public.finalize_pack_order(
      'd0000000-0000-4000-8000-000000000001'::uuid, 'booster-order:acct1:idem-1',
      array['1-A030-C', '1-A030-C', '1-A097-UC', '1-A059-R', '1-A041-SR'], 1
    ) ->> 'state'
  ),
  'finalized',
  'finalize applies the draw and advances the pity counter'
);
select is(
  (select counter from public.pack_pity_counter where account_id = 'd0000000-0000-4000-8000-000000000001'::uuid),
  1,
  'pity counter advances to the finalized value'
);
select is(
  (
    select public.finalize_pack_order(
      'd0000000-0000-4000-8000-000000000001'::uuid, 'booster-order:acct1:idem-1',
      array['1-A030-C', '1-A030-C', '1-A097-UC', '1-A059-R', '1-A048-SR'], 99
    ) ->> 'state'
  ),
  'replay',
  'finalize resend after drawn replays the original draw and ignores new arguments'
);
select is(
  (
    select public.finalize_pack_order(
      'd0000000-0000-4000-8000-000000000001'::uuid, 'booster-order:acct1:idem-1',
      array['1-A030-C', '1-A030-C', '1-A097-UC', '1-A059-R', '1-A048-SR'], 99
    ) -> 'drawn_printing_ids'
  ),
  '["1-A030-C", "1-A030-C", "1-A097-UC", "1-A059-R", "1-A041-SR"]'::jsonb,
  'replayed drawn_printing_ids are the original draw, not the resend arguments'
);

-- 別accountのcounterは独立(15)
select is(
  (
    select public.reserve_pack_order(
      'd0000000-0000-4000-8000-000000000002'::uuid, 'idem-1', 'booster-order:acct2:idem-1',
      'BOOSTER_V1', 1, 10
    ) ->> 'pity_counter_before'
  ),
  '0',
  'a different account starts at counter 0 regardless of another account''s progress'
);

-- 別のidempotency_keyでreserveしてから、他方のfinalizeでcounterが動いた後にfinalizeするとstale (16-17)
select is(
  (
    select public.reserve_pack_order(
      'd0000000-0000-4000-8000-000000000001'::uuid, 'idem-2', 'booster-order:acct1:idem-2',
      'BOOSTER_V1', 1, 10
    ) ->> 'pity_counter_before'
  ),
  '1',
  'a second reservation reads the counter already advanced by the first finalize'
);
-- counterを手動でずらし、reserve時点のpity_counter_before(1)と食い違わせてstaleを再現する
update public.pack_pity_counter set counter = 5 where account_id = 'd0000000-0000-4000-8000-000000000001'::uuid;
select is(
  (
    select public.finalize_pack_order(
      'd0000000-0000-4000-8000-000000000001'::uuid, 'booster-order:acct1:idem-2',
      array['1-A030-C', '1-A030-C', '1-A097-UC', '1-A059-R', '1-A048-SR'], 2
    ) ->> 'state'
  ),
  'stale_pity_state',
  'finalize refuses to apply a counter delta computed against a stale pity_counter_before'
);

-- 入力検証 (18-20)
select throws_ok(
  $$ select public.reserve_pack_order(
    'd0000000-0000-4000-8000-000000000001'::uuid, 'idem-3', 'booster-order:acct1:idem-3',
    'not-a-pack-id', 1, 10
  ) $$,
  '22023',
  'PACK_ORDER_INPUT_INVALID',
  'malformed pack_definition_id is rejected before any row is written'
);
select throws_ok(
  $$ select public.finalize_pack_order(
    'd0000000-0000-4000-8000-000000000001'::uuid, 'booster-order:acct1:idem-1',
    array['not-a-printing-id'], 2
  ) $$,
  '22023',
  'PACK_ORDER_INPUT_INVALID',
  'a drawn_printing_ids array that is not exactly 5 well-formed printingIds is rejected'
);
select throws_ok(
  $$ select public.finalize_pack_order(
    'd0000000-0000-4000-8000-000000000001'::uuid, 'booster-order:does-not-exist',
    array['1-A030-C', '1-A030-C', '1-A097-UC', '1-A059-R', '1-A048-SR'], 2
  ) $$,
  '22023',
  'PACK_ORDER_NOT_FOUND',
  'finalize without a matching reserve is rejected'
);

select * from finish();
rollback;
