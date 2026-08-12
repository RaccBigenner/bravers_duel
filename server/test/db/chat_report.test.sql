begin;

-- OLG-501/502: 通報の証跡保存(target_message/context_before/context_afterのスナップショット)と
-- 受付番号(receipt_id)の重複防止をpgTAPで検証する(docs/COMMUNITY_GUIDELINES_DRAFT.md §5)。
-- Supabase CLI 2.111.0がpgTAPをextensions schemaへ用意してから実行する。
set local search_path = extensions, public;
select plan(28);

-- schema (1-6)
select has_table('public', 'chat_report', 'chat_report table exists');
select columns_are(
  'public',
  'chat_report',
  array[
    'report_id', 'receipt_id', 'reporter_account_id', 'sender_account_id', 'category',
    'channel_id', 'target_message', 'context_before', 'context_after', 'status',
    'reported_at', 'resolved_at'
  ]::name[],
  'chat_report columns stay minimal'
);
select col_is_pk('public', 'chat_report', 'report_id', 'report_id is primary key');
select col_is_unique('public', 'chat_report', array['receipt_id'], 'receipt_id is unique (duplicate submission guard)');
select fk_ok(
  'public', 'chat_report', 'reporter_account_id', 'public', 'account', 'account_id',
  'reporter_account_id references account.account_id'
);
select fk_ok(
  'public', 'chat_report', 'sender_account_id', 'public', 'account', 'account_id',
  'sender_account_id references account.account_id'
);

-- RLS / ACL: 証跡は運営でも直接書き換えられない。RPC経由の追記のみ許可する (7-13)
select ok(
  (select relrowsecurity from pg_class where oid = 'public.chat_report'::regclass),
  'chat_report RLS enabled'
);
select policies_are('public', 'chat_report', array[]::name[], 'chat_report has no Data API policy');
select table_privs_are('public', 'chat_report', 'anon', array[]::name[], 'anon cannot access chat_report');
select table_privs_are(
  'public', 'chat_report', 'authenticated', array[]::name[], 'authenticated cannot access chat_report'
);
select table_privs_are(
  'public', 'chat_report', 'service_role', array[]::name[],
  'service_role has no direct table privilege, only the RPC below'
);
select function_privs_are(
  'public', 'submit_chat_report',
  array['uuid', 'uuid', 'text', 'text', 'text', 'jsonb', 'jsonb', 'jsonb', 'timestamptz']::name[],
  'anon', array[]::name[], 'anon cannot submit a chat report'
);
select function_privs_are(
  'public', 'submit_chat_report',
  array['uuid', 'uuid', 'text', 'text', 'text', 'jsonb', 'jsonb', 'jsonb', 'timestamptz']::name[],
  'service_role', array['EXECUTE']::name[], 'service role can submit a chat report through the RPC'
);

-- fixtures: 通報者・送信者の2アカウント。account/walletはOLG-200 triggerで自動発行される。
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
from (values
  ('e0000000-0000-4000-8000-000000000061'::uuid),
  ('e0000000-0000-4000-8000-000000000062'::uuid)
) as fixture_accounts(account_id);
insert into auth.users (id, is_anonymous, raw_user_meta_data)
select account_id, true, jsonb_build_object(
  'guest_bootstrap_attempt_id',
    ('90000000-0000-4000-8000-' || substr(md5(account_id::text || ':attempt'), 1, 12))::uuid,
  'guest_bootstrap_claim_id',
    ('91000000-0000-4000-8000-' || substr(md5(account_id::text || ':claim'), 1, 12))::uuid
)
from (values
  ('e0000000-0000-4000-8000-000000000061'::uuid),
  ('e0000000-0000-4000-8000-000000000062'::uuid)
) as fixture_accounts(account_id);

-- submit_chat_report: 初回提出で証跡がそのまま固定される (14-16)
select is(
  (
    select public.submit_chat_report(
      'e0000000-0000-4000-8000-000000000061'::uuid, 'e0000000-0000-4000-8000-000000000062'::uuid,
      'RPT-20260812-000001', 'abusiveLanguage', 'ch:lobby',
      '{"messageId": "msg-1", "senderAccountId": "e0000000-0000-4000-8000-000000000062", "sentAtEpochMs": 1755000000000, "body": "yo"}'::jsonb,
      '[{"messageId": "msg-0", "body": "hi"}]'::jsonb,
      '[]'::jsonb,
      '2026-08-12T10:00:00Z'::timestamptz
    ) ->> 'state'
  ),
  'created',
  'first submission creates the evidence row'
);
select is(
  (select count(*)::int from public.chat_report),
  1,
  'exactly one report row after the first submission'
);
select is(
  (
    select jsonb_build_object(
      'target_message', target_message,
      'context_before', context_before,
      'context_after', context_after,
      'category', category,
      'channel_id', channel_id
    )
    from public.chat_report where receipt_id = 'RPT-20260812-000001'
  ),
  jsonb_build_object(
    'target_message', '{"messageId": "msg-1", "senderAccountId": "e0000000-0000-4000-8000-000000000062", "sentAtEpochMs": 1755000000000, "body": "yo"}'::jsonb,
    'context_before', '[{"messageId": "msg-0", "body": "hi"}]'::jsonb,
    'context_after', '[]'::jsonb,
    'category', 'abusiveLanguage',
    'channel_id', 'ch:lobby'
  ),
  'the stored evidence is an exact snapshot of what was submitted'
);

-- submit_chat_report: 受付番号の重複再送は新しい行を作らず既存の証跡も書き換えない (17-19)
select is(
  (
    select public.submit_chat_report(
      'e0000000-0000-4000-8000-000000000061'::uuid, 'e0000000-0000-4000-8000-000000000062'::uuid,
      'RPT-20260812-000001', 'spam', 'ch:lobby',
      '{"messageId": "msg-9", "senderAccountId": "e0000000-0000-4000-8000-000000000062", "sentAtEpochMs": 1755000009000, "body": "different"}'::jsonb,
      '[]'::jsonb,
      '[]'::jsonb,
      '2026-08-12T10:05:00Z'::timestamptz
    ) ->> 'state'
  ),
  'receipt_conflict',
  'resubmitting the same receipt_id is rejected instead of creating a duplicate'
);
select is(
  (select count(*)::int from public.chat_report),
  1,
  'still exactly one report row after the duplicate receipt_id attempt'
);
select is(
  (select category from public.chat_report where receipt_id = 'RPT-20260812-000001'),
  'abusiveLanguage',
  'the original evidence is untouched by the rejected duplicate'
);

-- submit_chat_report: 自己通報・account不在はinvalidで行を増やさない (20-23)
select is(
  (
    select public.submit_chat_report(
      'e0000000-0000-4000-8000-000000000061'::uuid, 'e0000000-0000-4000-8000-000000000061'::uuid,
      'RPT-20260812-000002', 'spam', 'ch:lobby',
      '{"messageId": "msg-2"}'::jsonb, '[]'::jsonb, '[]'::jsonb,
      '2026-08-12T10:10:00Z'::timestamptz
    ) ->> 'state'
  ),
  'invalid',
  'reporting your own message is rejected'
);
select is(
  (
    select public.submit_chat_report(
      'f0000000-0000-4000-8000-000000000098'::uuid, 'e0000000-0000-4000-8000-000000000062'::uuid,
      'RPT-20260812-000003', 'spam', 'ch:lobby',
      '{"messageId": "msg-3"}'::jsonb, '[]'::jsonb, '[]'::jsonb,
      '2026-08-12T10:11:00Z'::timestamptz
    ) ->> 'state'
  ),
  'invalid',
  'a nonexistent reporter account is rejected'
);
select is(
  (
    select public.submit_chat_report(
      'e0000000-0000-4000-8000-000000000061'::uuid, 'f0000000-0000-4000-8000-000000000099'::uuid,
      'RPT-20260812-000004', 'spam', 'ch:lobby',
      '{"messageId": "msg-4"}'::jsonb, '[]'::jsonb, '[]'::jsonb,
      '2026-08-12T10:12:00Z'::timestamptz
    ) ->> 'state'
  ),
  'invalid',
  'a nonexistent sender account is rejected'
);
select is(
  (select count(*)::int from public.chat_report),
  1,
  'self-report and nonexistent-account attempts left no new rows'
);

-- submit_chat_report: 入力不正はraise exceptionでrejectされ、行は増えない (24-28)
select throws_ok(
  $$ select public.submit_chat_report(
    'e0000000-0000-4000-8000-000000000061'::uuid, 'e0000000-0000-4000-8000-000000000062'::uuid,
    'not-a-receipt-id', 'spam', 'ch:lobby',
    '{"messageId": "msg-5"}'::jsonb, '[]'::jsonb, '[]'::jsonb,
    '2026-08-12T10:13:00Z'::timestamptz
  ) $$,
  '22023',
  'INVALID_CHAT_REPORT_INPUT',
  'a malformed receipt_id is rejected before any row is written'
);
select throws_ok(
  $$ select public.submit_chat_report(
    'e0000000-0000-4000-8000-000000000061'::uuid, 'e0000000-0000-4000-8000-000000000062'::uuid,
    'RPT-20260812-000005', 'not-a-real-category', 'ch:lobby',
    '{"messageId": "msg-6"}'::jsonb, '[]'::jsonb, '[]'::jsonb,
    '2026-08-12T10:14:00Z'::timestamptz
  ) $$,
  '22023',
  'INVALID_CHAT_REPORT_INPUT',
  'an unknown category is rejected'
);
select throws_ok(
  $$ select public.submit_chat_report(
    'e0000000-0000-4000-8000-000000000061'::uuid, 'e0000000-0000-4000-8000-000000000062'::uuid,
    'RPT-20260812-000006', 'spam', 'ch:lobby',
    jsonb_build_object('body', repeat('x', 2048)), '[]'::jsonb, '[]'::jsonb,
    '2026-08-12T10:15:00Z'::timestamptz
  ) $$,
  '22023',
  'INVALID_CHAT_REPORT_INPUT',
  'an oversized target_message snapshot is rejected'
);
select throws_ok(
  $$ select public.submit_chat_report(
    'e0000000-0000-4000-8000-000000000061'::uuid, 'e0000000-0000-4000-8000-000000000062'::uuid,
    'RPT-20260812-000007', 'spam', 'ch:lobby',
    '{"messageId": "msg-7"}'::jsonb,
    '[{"m":1},{"m":2},{"m":3},{"m":4},{"m":5},{"m":6}]'::jsonb,
    '[]'::jsonb,
    '2026-08-12T10:16:00Z'::timestamptz
  ) $$,
  '22023',
  'INVALID_CHAT_REPORT_INPUT',
  'a context_before snapshot longer than 5 messages is rejected'
);
select is(
  (select count(*)::int from public.chat_report),
  1,
  'every invalid-input attempt left the evidence table untouched'
);

select * from finish();
rollback;
