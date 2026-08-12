begin;

-- Supabase CLI 2.111.0がpgTAPをextensions schemaへ用意してから実行する。
set local search_path = extensions, public;
select plan(19);

-- schema / RLS / ACL (1-6)
select has_table('public', 'saved_deck', 'saved_deck table exists');
select col_is_pk('public', 'saved_deck', 'deck_id', 'deck_id is primary key');
select fk_ok('public', 'saved_deck', 'account_id', 'public', 'account', 'account_id', 'deck belongs to account');
select ok((select relrowsecurity from pg_class where oid = 'public.saved_deck'::regclass), 'saved_deck RLS enabled');
select policies_are('public', 'saved_deck', array[]::name[], 'saved_deck has no Data API policy');
select table_privs_are('public', 'saved_deck', 'anon', array[]::name[], 'anon cannot access saved_deck');

-- fixtures: 2つのgame accountを作る。account/walletはOLG-200 triggerで自動発行される。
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
from (values ('d0000000-0000-4000-8000-000000000001'::uuid), ('d0000000-0000-4000-8000-000000000002'::uuid)) as fixture_accounts(account_id);
insert into auth.users (id, is_anonymous, raw_user_meta_data)
select account_id, true, jsonb_build_object(
  'guest_bootstrap_attempt_id',
    ('90000000-0000-4000-8000-' || substr(md5(account_id::text || ':attempt'), 1, 12))::uuid,
  'guest_bootstrap_claim_id',
    ('91000000-0000-4000-8000-' || substr(md5(account_id::text || ':claim'), 1, 12))::uuid
)
from (values ('d0000000-0000-4000-8000-000000000001'::uuid), ('d0000000-0000-4000-8000-000000000002'::uuid)) as fixture_accounts(account_id);

-- list_owned_cards: AVAILABLEなACCOUNT所持だけをprintingId単位で集計する (7-9)
select is(
  (select public.list_owned_cards('d0000000-0000-4000-8000-000000000001'::uuid)),
  '[]'::jsonb,
  'no cards owned yet -> empty array'
);
select public.issue_card_instance(
  'e0000000-0000-4000-8000-000000000001'::uuid, '1-C001-SR', 'ACCOUNT',
  'd0000000-0000-4000-8000-000000000001'::uuid, 'AVAILABLE', 'STANDARD',
  'TEST_GRANT', 'test-grant-1', 'SYSTEM', 'TEST_GRANT', 'TEST_ORDER', 'test-grant-1'
);
select public.issue_card_instance(
  'e0000000-0000-4000-8000-000000000002'::uuid, '1-C001-SR', 'ACCOUNT',
  'd0000000-0000-4000-8000-000000000001'::uuid, 'AVAILABLE', 'STANDARD',
  'TEST_GRANT', 'test-grant-2', 'SYSTEM', 'TEST_GRANT', 'TEST_ORDER', 'test-grant-2'
);
select is(
  (select public.list_owned_cards('d0000000-0000-4000-8000-000000000001'::uuid)),
  '[{"count": 2, "printing_id": "1-C001-SR"}]'::jsonb,
  'two copies of the same printing collapse into one grouped row'
);

-- create_saved_deck: 初回作成・厳密一致replay・不一致はconflict (10-14)
select is(
  (
    select public.create_saved_deck(
      'f0000000-0000-4000-8000-000000000001'::uuid,
      'd0000000-0000-4000-8000-000000000001'::uuid,
      'マイデッキ', array['1-C001-SR', '1-C002-SR'], array['1-C001-SR', '1-C001-SR'],
      'FREE_V1', 1, 'deck-create-1'
    ) ->> 'state'
  ),
  'created',
  'first save creates the deck'
);
select is(
  (select count(*)::int from public.saved_deck where account_id = 'd0000000-0000-4000-8000-000000000001'::uuid),
  1,
  'exactly one deck row after the first save'
);
select is(
  (
    select public.create_saved_deck(
      'f0000000-0000-4000-8000-000000000001'::uuid,
      'd0000000-0000-4000-8000-000000000001'::uuid,
      'マイデッキ', array['1-C001-SR', '1-C002-SR'], array['1-C001-SR', '1-C001-SR'],
      'FREE_V1', 1, 'deck-create-1'
    ) ->> 'state'
  ),
  'replay',
  'identical resend replays instead of creating a duplicate'
);
select throws_ok(
  $$ select public.create_saved_deck(
    'f0000000-0000-4000-8000-000000000001'::uuid,
    'd0000000-0000-4000-8000-000000000001'::uuid,
    '別の名前', array['1-C001-SR', '1-C002-SR'], array['1-C001-SR', '1-C001-SR'],
    'FREE_V1', 1, 'deck-create-1'
  ) $$,
  '22023',
  'SAVED_DECK_CREATE_CONFLICT',
  'same deck_id with different content is rejected, not silently overwritten'
);
select throws_ok(
  $$ select public.create_saved_deck(
    'f0000000-0000-4000-8000-000000000002'::uuid,
    'd0000000-0000-4000-8000-000000000001'::uuid,
    'マイデッキ', array['not-a-printing-id'], array['1-C001-SR'],
    'FREE_V1', 1, 'deck-create-2'
  ) $$,
  '22023',
  'SAVED_DECK_INPUT_INVALID',
  'malformed printingId is rejected before any row is written'
);

-- update_saved_deck: compare-and-set・他人のデッキはnot_found (15-18)
select is(
  (
    select public.update_saved_deck(
      'f0000000-0000-4000-8000-000000000001'::uuid,
      'd0000000-0000-4000-8000-000000000001'::uuid,
      1, '改名後', array['1-C001-SR', '1-C002-SR'], array['1-C001-SR', '1-C001-SR', '1-C002-SR'],
      'FREE_V1', 1
    ) ->> 'state'
  ),
  'updated',
  'update with matching version succeeds'
);
select is(
  (
    select public.update_saved_deck(
      'f0000000-0000-4000-8000-000000000001'::uuid,
      'd0000000-0000-4000-8000-000000000001'::uuid,
      1, 'さらに改名', array['1-C001-SR', '1-C002-SR'], array['1-C001-SR', '1-C001-SR'],
      'FREE_V1', 1
    ) ->> 'state'
  ),
  'version_mismatch',
  'stale expected_version is rejected'
);
select is(
  (
    select public.update_saved_deck(
      'f0000000-0000-4000-8000-000000000001'::uuid,
      'd0000000-0000-4000-8000-000000000002'::uuid,
      2, '乗っ取り', array['1-C001-SR', '1-C002-SR'], array['1-C001-SR'],
      'FREE_V1', 1
    ) ->> 'state'
  ),
  'not_found',
  'a different account cannot update someone else''s deck'
);
select is(
  (select name from public.saved_deck where deck_id = 'f0000000-0000-4000-8000-000000000001'::uuid),
  '改名後',
  'the deck row reflects only the successful update'
);

-- delete_saved_deck: version一致で削除・再送はreplay・他人は不可 (19-20)
select is(
  (
    select public.delete_saved_deck(
      'f0000000-0000-4000-8000-000000000001'::uuid,
      'd0000000-0000-4000-8000-000000000002'::uuid,
      2
    ) ->> 'state'
  ),
  'replay',
  'a different account deleting a nonexistent-to-them deck is treated as a harmless replay'
);
select is(
  (
    select public.delete_saved_deck(
      'f0000000-0000-4000-8000-000000000001'::uuid,
      'd0000000-0000-4000-8000-000000000001'::uuid,
      2
    ) ->> 'state'
  ),
  'deleted',
  'owner delete with matching version succeeds'
);

select * from finish();
rollback;
