begin;

-- Supabase CLI 2.111.0がpgTAPをextensions schemaへ用意してから実行する。
set local search_path = extensions, public;
select plan(16);

-- schema / RLS / ACL (1-5)
select has_table('public', 'admin_audit_log', 'admin_audit_log table exists');
select ok((select relrowsecurity from pg_class where oid = 'public.admin_audit_log'::regclass), 'admin_audit_log RLS enabled');
select policies_are('public', 'admin_audit_log', array[]::name[], 'admin_audit_log has no Data API policy');
select table_privs_are('public', 'admin_audit_log', 'anon', array[]::name[], 'anon cannot access admin_audit_log');
select table_privs_are('public', 'admin_audit_log', 'authenticated', array[]::name[], 'authenticated cannot access admin_audit_log');

-- SYSTEM_SEED: issue_card_instanceでSYSTEM_STOCK_ARCHIVE個体を直接発行できる (6-7)
select public.issue_card_instance(
  'f0000000-0000-4000-8000-000000000021'::uuid, '1-A030-C', 'SYSTEM_SHOP',
  null, 'SYSTEM_STOCK_ARCHIVE', 'STANDARD',
  'SYSTEM_SEED', 'seed-batch-1', 'SYSTEM', 'SYSTEM_SEED', 'SYSTEM_SEED_BATCH', 'seed-batch-1-0'
);
select is(
  (select state from public.card_instance where instance_id = 'f0000000-0000-4000-8000-000000000021'::uuid),
  'SYSTEM_STOCK_ARCHIVE',
  'issue_card_instance accepts SYSTEM_STOCK_ARCHIVE for a SYSTEM_SHOP-owned instance'
);
select throws_ok(
  $$ select public.issue_card_instance(
    'f0000000-0000-4000-8000-000000000099'::uuid, '1-A030-C', 'ACCOUNT',
    null, 'SYSTEM_STOCK_ARCHIVE', 'STANDARD',
    'SYSTEM_SEED', 'bad-seed', 'SYSTEM', 'SYSTEM_SEED', 'SYSTEM_SEED_BATCH', 'bad-seed'
  ) $$,
  '22023',
  null,
  'SYSTEM_STOCK_ARCHIVE is still rejected for an ACCOUNT-owned instance'
);

-- 日次振り分け: SYSTEM_STOCK⇔SYSTEM_STOCK_ARCHIVEはtransfer_card_instanceで同一owner内遷移する (8-10)
select public.issue_card_instance(
  'f0000000-0000-4000-8000-000000000022'::uuid, '1-A030-C', 'SYSTEM_SHOP',
  null, 'SYSTEM_STOCK', 'STANDARD',
  'PLAYER_SALE', 'seed-22', 'SYSTEM', 'NPC_BUYBACK_STOCK', 'NPC_BUYBACK', 'seed-22'
);
select is(
  (
    select public.transfer_card_instance(
      'f0000000-0000-4000-8000-000000000022'::uuid, 'SYSTEM_SHOP', null, 'SYSTEM_STOCK',
      'SYSTEM_SHOP', null, 'SYSTEM_STOCK_ARCHIVE',
      'SYSTEM', 'NPC_STOCK_ARCHIVE', 'NPC_STOCK_ADJUSTMENT', 'adjust-1'
    ) ->> 'state'
  ),
  'transferred',
  'overflow instance moves SYSTEM_STOCK -> SYSTEM_STOCK_ARCHIVE via transfer_card_instance'
);
select is(
  (
    select public.transfer_card_instance(
      'f0000000-0000-4000-8000-000000000022'::uuid, 'SYSTEM_SHOP', null, 'SYSTEM_STOCK_ARCHIVE',
      'SYSTEM_SHOP', null, 'SYSTEM_STOCK',
      'SYSTEM', 'NPC_STOCK_RESTOCK', 'NPC_STOCK_ADJUSTMENT', 'adjust-2'
    ) ->> 'state'
  ),
  'transferred',
  'restock moves SYSTEM_STOCK_ARCHIVE -> SYSTEM_STOCK via transfer_card_instance'
);
select is(
  (select state from public.card_instance where instance_id = 'f0000000-0000-4000-8000-000000000022'::uuid),
  'SYSTEM_STOCK',
  'instance is purchasable again after restock'
);

-- record_admin_audit_log: 成立・同一reference再送はreplay・別内容は衝突拒否 (11-14)
select is(
  (
    select public.record_admin_audit_log(
      'SYSTEM_SEED_BATCH', 'racc', 'vol1 safety stock', 'SYSTEM_SEED_BATCH', 'seed-batch-1',
      '{"printingId":"1-A030-C","quantity":1}'::jsonb
    ) ->> 'state'
  ),
  'recorded',
  'first audit log write for a reference_id records'
);
select is(
  (
    select public.record_admin_audit_log(
      'SYSTEM_SEED_BATCH', 'racc', 'vol1 safety stock', 'SYSTEM_SEED_BATCH', 'seed-batch-1',
      '{"printingId":"1-A030-C","quantity":1}'::jsonb
    ) ->> 'state'
  ),
  'replay',
  'resend of the same reference_id with identical content replays'
);
select throws_ok(
  $$ select public.record_admin_audit_log(
    'SYSTEM_SEED_BATCH', 'racc', 'a different reason', 'SYSTEM_SEED_BATCH', 'seed-batch-1',
    '{"printingId":"1-A030-C","quantity":1}'::jsonb
  ) $$,
  '22023',
  'ADMIN_AUDIT_LOG_CONFLICT',
  'same reference_id with different content is rejected, not silently overwritten'
);
select throws_ok(
  $$ select public.record_admin_audit_log(
    'not-a-valid-action', 'racc', 'reason', 'SYSTEM_SEED_BATCH', 'bad-action',
    '{}'::jsonb
  ) $$,
  '22023',
  'ADMIN_AUDIT_LOG_INPUT_INVALID',
  'malformed action code is rejected before any row is written'
);

-- 空文字の理由・承認者は拒否される (15-16)
select throws_ok(
  $$ select public.record_admin_audit_log(
    'SYSTEM_SEED_BATCH', '', 'reason', 'SYSTEM_SEED_BATCH', 'blank-actor',
    '{}'::jsonb
  ) $$,
  '22023',
  'ADMIN_AUDIT_LOG_INPUT_INVALID',
  'blank actor is rejected'
);
select throws_ok(
  $$ select public.record_admin_audit_log(
    'SYSTEM_SEED_BATCH', 'racc', '', 'SYSTEM_SEED_BATCH', 'blank-reason',
    '{}'::jsonb
  ) $$,
  '22023',
  'ADMIN_AUDIT_LOG_INPUT_INVALID',
  'blank reason is rejected'
);

select * from finish();
rollback;
