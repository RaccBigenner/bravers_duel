begin;

-- Supabase CLI 2.111.0がpgTAPをextensions schemaへ用意してから実行する。
set local search_path = extensions, public;
select plan(14);

-- schema / RLS / ACL (1-6)
select has_table('public', 'starter_claim', 'starter claim table exists');
select col_is_pk('public', 'starter_claim', 'account_id', 'account_id is primary key');
select fk_ok('public', 'starter_claim', 'account_id', 'public', 'account', 'account_id', 'claim belongs to account');
select ok((select relrowsecurity from pg_class where oid = 'public.starter_claim'::regclass), 'starter_claim RLS enabled');
select policies_are('public', 'starter_claim', array[]::name[], 'starter_claim has no Data API policy');
select table_privs_are('public', 'starter_claim', 'anon', array[]::name[], 'anon cannot access starter_claim');

-- fixtures: 1つのgame accountを作る。account/walletはOLG-200 triggerで自動発行される。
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
from (values ('c0000000-0000-4000-8000-000000000001'::uuid)) as fixture_accounts(account_id);
insert into auth.users (id, is_anonymous, raw_user_meta_data)
select account_id, true, jsonb_build_object(
  'guest_bootstrap_attempt_id',
    ('90000000-0000-4000-8000-' || substr(md5(account_id::text || ':attempt'), 1, 12))::uuid,
  'guest_bootstrap_claim_id',
    ('91000000-0000-4000-8000-' || substr(md5(account_id::text || ':claim'), 1, 12))::uuid
)
from (values ('c0000000-0000-4000-8000-000000000001'::uuid)) as fixture_accounts(account_id);

-- claim_free_starter: 初回claim・厳密一致replay・別starterはalready_claimed (7-14)
select is(
  (
    select public.claim_free_starter(
      'c0000000-0000-4000-8000-000000000001'::uuid, 'STARTER_SLASH', 1, 'starter-free-c1'
    ) ->> 'state'
  ),
  'claimed',
  'first claim succeeds'
);
select is(
  (select starter_id from public.starter_claim where account_id = 'c0000000-0000-4000-8000-000000000001'::uuid),
  'STARTER_SLASH',
  'claim row records the chosen starter'
);
select is(
  (
    select public.claim_free_starter(
      'c0000000-0000-4000-8000-000000000001'::uuid, 'STARTER_SLASH', 1, 'starter-free-c1'
    ) ->> 'state'
  ),
  'replay',
  'identical resend replays instead of re-claiming'
);
select is(
  (
    select public.claim_free_starter(
      'c0000000-0000-4000-8000-000000000001'::uuid, 'STARTER_CHOIR', 1, 'starter-free-c1'
    ) ->> 'state'
  ),
  'already_claimed',
  'a different starter choice is rejected once one is already claimed'
);
select is(
  (
    select public.claim_free_starter(
      'c0000000-0000-4000-8000-000000000001'::uuid, 'STARTER_CHOIR', 1, 'starter-free-c1'
    ) ->> 'starter_id'
  ),
  'STARTER_SLASH',
  'already_claimed reports which starter actually won the claim'
);
select is(
  (select count(*)::int from public.starter_claim where account_id = 'c0000000-0000-4000-8000-000000000001'::uuid),
  1,
  'at most one claim row per account regardless of retries'
);
select throws_ok(
  $$ select public.claim_free_starter(
    'c0000000-0000-4000-8000-000000000001'::uuid, 'not-a-starter-id', 1, 'starter-free-c1'
  ) $$,
  '22023',
  'STARTER_CLAIM_INPUT_INVALID',
  'malformed starter_id is rejected before any row is written'
);
select throws_ok(
  $$ select public.claim_free_starter(
    null, 'STARTER_SLASH', 1, 'starter-free-null'
  ) $$,
  '22023',
  'STARTER_CLAIM_INPUT_INVALID',
  'null account_id is rejected'
);

select * from finish();
rollback;
