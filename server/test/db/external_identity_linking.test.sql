begin;

set local search_path = extensions, public;
select plan(36);

-- 1-4: external_identity shape
select has_table('public', 'external_identity', 'external_identity exists');
select columns_are(
  'public',
  'external_identity',
  array[
    'identity_id', 'account_id', 'provider', 'issuer', 'subject',
    'email', 'email_verified', 'linked_at'
  ]::name[],
  'external_identity columns stay minimal'
);
select col_is_pk('public', 'external_identity', 'identity_id', 'identity_id is the sole primary key');
select fk_ok(
  'public', 'external_identity', 'account_id',
  'public', 'account', 'account_id',
  'external_identity.account_id references account.account_id'
);

-- 5-6: uniqueness invariants from design 8.3
select col_is_unique(
  'public', 'external_identity', array['issuer', 'subject'],
  '(issuer, subject) is unique'
);
select col_is_unique(
  'public', 'external_identity', array['account_id', 'provider'],
  '(account_id, provider) is unique'
);

-- 7-11: external_identity RLS/privs
select ok(
  (select relrowsecurity from pg_class where oid = 'public.external_identity'::regclass),
  'external_identity RLS is enabled'
);
select policies_are('public', 'external_identity', array[]::name[], 'no client-facing RLS policy');
select table_privs_are('public', 'external_identity', 'anon', array[]::name[], 'anon has no privilege');
select table_privs_are(
  'public', 'external_identity', 'authenticated', array[]::name[], 'authenticated has no privilege'
);
select table_privs_are(
  'public', 'external_identity', 'service_role', array['SELECT']::name[], 'service_role can only SELECT'
);

-- 12-13: identity_link_attempt shape + RLS
select has_table('public', 'identity_link_attempt', 'identity_link_attempt exists');
select ok(
  (select relrowsecurity from pg_class where oid = 'public.identity_link_attempt'::regclass),
  'identity_link_attempt RLS is enabled'
);

-- 14-16: identity_link_attempt privs (no service_role grant at all, mirrors app_session)
select table_privs_are('public', 'identity_link_attempt', 'anon', array[]::name[], 'anon has no privilege');
select table_privs_are(
  'public', 'identity_link_attempt', 'authenticated', array[]::name[], 'authenticated has no privilege'
);
select table_privs_are(
  'public', 'identity_link_attempt', 'service_role', array[]::name[], 'service_role has no direct privilege'
);

-- 17: account cooldown column
select has_column('public', 'account', 'identity_link_cooldown_until', 'account gained the cooldown column');

-- 18-20: the 3 RPCs are SECURITY DEFINER and not directly executable
select is_definer('public', 'begin_identity_link_attempt',
  array['uuid', 'text', 'text', 'smallint', 'text', 'text']::name[], 'begin RPC is SECURITY DEFINER');
select is_definer('public', 'claim_identity_link_attempt',
  array['text']::name[], 'claim RPC is SECURITY DEFINER');
select is_definer('public', 'finalize_identity_link',
  array['uuid', 'text', 'text', 'text', 'boolean', 'interval']::name[], 'finalize RPC is SECURITY DEFINER');

-- setup: two accounts via the OLG-111 trigger path
create temporary table olg112_test_accounts (
  label text primary key,
  id uuid not null unique
) on commit drop;
insert into olg112_test_accounts values ('a', gen_random_uuid()), ('b', gen_random_uuid());
insert into auth.users (id, is_anonymous)
select id, true from olg112_test_accounts;

-- 21: happy path begin -> claim -> finalize
select lives_ok(
  format(
    $$select public.begin_identity_link_attempt(%L::uuid, 'google', %L, 1::smallint, %L, %L)$$,
    (select id from olg112_test_accounts where label = 'a'),
    repeat('aa', 32),
    repeat('n', 43),
    repeat('v', 43)
  ),
  'account a can begin a google link attempt'
);

select results_eq(
  format(
    $$select (public.claim_identity_link_attempt(%L) ->> 'account_id')::uuid$$,
    repeat('aa', 32)
  ),
  format($$select %L::uuid$$, (select id from olg112_test_accounts where label = 'a')),
  'claim returns the owning account_id'
);

select throws_ok(
  format($$select public.claim_identity_link_attempt(%L)$$, repeat('aa', 32)),
  '22023',
  'LINK_ATTEMPT_NOT_FOUND',
  'a second claim of the same state_digest is rejected (single use)'
);

select results_eq(
  $$
    select (
      public.finalize_identity_link(
        attempt.attempt_id, 'https://accounts.example', 'subject-a', 'a@example.com', true
      ) ->> 'account_id'
    )::uuid
    from public.identity_link_attempt as attempt
    join pg_temp.olg112_test_accounts as test_account
      on test_account.id = attempt.account_id
    where test_account.label = 'a' and attempt.attempt_state = 'CALLBACK_RECEIVED'
  $$,
  format($$select %L::uuid$$, (select id from olg112_test_accounts where label = 'a')),
  'finalize links the identity to account a'
);

select results_eq(
  $$
    select external.issuer, external.subject, external.account_id
    from public.external_identity as external
    join pg_temp.olg112_test_accounts as test_account
      on test_account.id = external.account_id
    where test_account.label = 'a'
  $$,
  $$select 'https://accounts.example'::text, 'subject-a'::text, (select id from pg_temp.olg112_test_accounts where label = 'a')$$,
  'external_identity row matches the verified claims'
);

select ok(
  (
    select not is_anonymous and retention_protected and identity_link_cooldown_until > statement_timestamp()
    from public.account
    where account_id = (select id from olg112_test_accounts where label = 'a')
  ),
  'linking clears is_anonymous, sets retention_protected, and starts the cooldown'
);

-- begin rejects a second attempt once the provider is already linked
select throws_ok(
  format(
    $$select public.begin_identity_link_attempt(%L::uuid, 'google', %L, 1::smallint, %L, %L)$$,
    (select id from olg112_test_accounts where label = 'a'),
    repeat('bb', 32),
    repeat('n', 43),
    repeat('v', 43)
  ),
  '22023',
  'PROVIDER_ALREADY_LINKED',
  'begin rejects a second google attempt once already linked'
);

-- unknown state_digest is rejected without existing
select throws_ok(
  format($$select public.claim_identity_link_attempt(%L)$$, repeat('ff', 32)),
  '22023',
  'LINK_ATTEMPT_NOT_FOUND',
  'claim rejects an unknown state_digest'
);

-- cross-account conflict: account b tries to finalize the SAME (issuer, subject) as account a
select lives_ok(
  format(
    $$select public.begin_identity_link_attempt(%L::uuid, 'google', %L, 1::smallint, %L, %L)$$,
    (select id from olg112_test_accounts where label = 'b'),
    repeat('cc', 32),
    repeat('n', 43),
    repeat('v', 43)
  ),
  'account b can begin its own google link attempt'
);
select lives_ok(
  format($$select public.claim_identity_link_attempt(%L)$$, repeat('cc', 32)),
  'account b can claim its own attempt'
);
select throws_ok(
  $$
    select public.finalize_identity_link(
      attempt.attempt_id, 'https://accounts.example', 'subject-a', null, false
    )
    from public.identity_link_attempt as attempt
    join pg_temp.olg112_test_accounts as test_account
      on test_account.id = attempt.account_id
    where test_account.label = 'b' and attempt.attempt_state = 'CALLBACK_RECEIVED'
  $$,
  '22023',
  'IDENTITY_ALREADY_LINKED_ELSEWHERE',
  'finalize refuses to attach an already-linked (issuer, subject) to a different account'
);
select is_empty(
  $$
    select 1
    from public.external_identity as external
    join pg_temp.olg112_test_accounts as test_account
      on test_account.id = external.account_id
    where test_account.label = 'b'
  $$,
  'the rejected cross-account finalize left no external_identity row for account b'
);

-- expired attempts are treated as not found
update public.identity_link_attempt
set expires_at = statement_timestamp() - interval '1 second'
where state_digest = decode(repeat('cc', 32), 'hex');
select throws_ok(
  $$
    select public.finalize_identity_link(
      attempt.attempt_id, 'https://accounts.example', 'subject-b', null, false
    )
    from public.identity_link_attempt as attempt
    where attempt.state_digest = decode(repeat('cc', 32), 'hex')
  $$,
  '22023',
  'LINK_ATTEMPT_NOT_FOUND',
  'finalize rejects an expired attempt'
);

-- input validation guards
select throws_ok(
  $$select public.begin_identity_link_attempt(null, 'google', repeat('11', 32), 1::smallint, repeat('n', 43), repeat('v', 43))$$,
  '22023',
  'INVALID_LINK_ATTEMPT_INPUT',
  'begin rejects a null account_id'
);
select throws_ok(
  format(
    $$select public.begin_identity_link_attempt(%L::uuid, 'twitter', repeat('22', 32), 1::smallint, repeat('n', 43), repeat('v', 43))$$,
    (select id from olg112_test_accounts where label = 'b')
  ),
  '22023',
  'INVALID_LINK_ATTEMPT_INPUT',
  'begin rejects a provider outside the allowlist'
);

-- (issuer, subject) uniqueness is enforced at the table level too
select throws_ok(
  format(
    $$insert into public.external_identity (account_id, provider, issuer, subject)
      values (%L::uuid, 'line', 'https://accounts.example', 'subject-a')$$,
    (select id from olg112_test_accounts where label = 'b')
  ),
  '23505',
  null,
  '(issuer, subject) unique constraint rejects a duplicate pair even for a different provider label'
);

select * from finish();
rollback;
