-- OLG-501/502: 通報の証跡保存（設計3.4「通報」）。
-- 「対象メッセージ、前後の文脈、CH、時刻、送信者、通報者を証跡として固定」を、運営でも
-- 書き換えられない追記型の記録として保存する（docs/COMMUNITY_GUIDELINES_DRAFT.md §5）。
-- 受付番号(RPT-YYYYMMDD-######)の生成・衝突時の再生成ロジックは
-- server/src/moderation/reportReceiptLogic.ts(OLG-502)で決定論的に確定済み。ここではその
-- 受付番号を書き込む先の器と、証跡そのものを固定するRPCを用意する。
--
-- CH本体(chat_message、OLG-501)はまだ無いため、対象メッセージ・前後文脈はchat_messageへの
-- FK参照ではなく、通報時点のスナップショットをjsonbでそのまま保存する。通常チャット原文は
-- 90日で削除・ローテーションされる想定(CHAT_MESSAGE_RETENTION_DAYS)のため、証跡がそれに
-- 引きずられて消えないようにするための設計判断。
create table public.chat_report (
  report_id uuid primary key default gen_random_uuid(),
  receipt_id text not null unique,
  reporter_account_id uuid not null references public.account (account_id) on delete cascade,
  sender_account_id uuid not null references public.account (account_id) on delete cascade,
  category text not null,
  channel_id text not null,
  target_message jsonb not null,
  context_before jsonb not null default '[]'::jsonb,
  context_after jsonb not null default '[]'::jsonb,
  status text not null default 'open',
  reported_at timestamptz not null default statement_timestamp(),
  resolved_at timestamptz,
  constraint chat_report_receipt_id_format check (
    receipt_id ~ '^RPT-[0-9]{8}-[0-9]{6}$'
  ),
  constraint chat_report_category check (
    category in (
      'abusiveLanguage', 'discriminationOrSexual', 'personalInformation',
      'threatOrSelfHarm', 'rmtOrFraud', 'spam', 'other'
    )
  ),
  constraint chat_report_channel_id_length check (
    char_length(channel_id) between 1 and 128
  ),
  constraint chat_report_status check (
    status in ('open', 'in_progress', 'resolved', 'dismissed')
  ),
  constraint chat_report_resolved_at_order check (
    resolved_at is null or resolved_at >= reported_at
  ),
  constraint chat_report_target_message_shape check (
    jsonb_typeof(target_message) = 'object'
    and octet_length(target_message::text) <= 2048
  ),
  constraint chat_report_context_before_shape check (
    jsonb_typeof(context_before) = 'array'
    and jsonb_array_length(context_before) <= 5
    and octet_length(context_before::text) <= 10240
  ),
  constraint chat_report_context_after_shape check (
    jsonb_typeof(context_after) = 'array'
    and jsonb_array_length(context_after) <= 5
    and octet_length(context_after::text) <= 10240
  ),
  constraint chat_report_sender_not_reporter check (
    sender_account_id <> reporter_account_id
  )
);

comment on table public.chat_report is
  'Player chat report evidence (design 3.4). Immutable snapshot of the reported message + surrounding context. Separate queue from support_ticket (OLG-406).';
comment on column public.chat_report.target_message is
  'Snapshot at report time: {messageId, senderAccountId, sentAtEpochMs, body}. Not an FK to chat_message — that table rotates on a 90-day retention, evidence must outlive it.';
comment on column public.chat_report.status is
  'Moderation lifecycle (open/in_progress/resolved/dismissed). resolved_at starts the 365-day MODERATION_RECORD_RETENTION_DAYS clock (protocol isModerationRecordPastRetention).';

create index chat_report_reporter_idx
  on public.chat_report (reporter_account_id, reported_at);
create index chat_report_sender_idx
  on public.chat_report (sender_account_id, reported_at);
create index chat_report_status_idx
  on public.chat_report (status, reported_at);

alter table public.chat_report enable row level security;

-- ゲームデータは必ずWorker APIを通す（他migrationと同じ方針）。Data APIからの直接
-- read/write権限を明示的に外し、限定RPCだけをservice_roleへ許可する。
revoke all on table public.chat_report from public, anon, authenticated, service_role;

create or replace function public.submit_chat_report(
  p_reporter_account_id uuid,
  p_sender_account_id uuid,
  p_receipt_id text,
  p_category text,
  p_channel_id text,
  p_target_message jsonb,
  p_context_before jsonb,
  p_context_after jsonb,
  p_reported_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_report public.chat_report%rowtype;
begin
  if p_reporter_account_id is null
    or p_sender_account_id is null
    or p_receipt_id is null
    or p_receipt_id !~ '^RPT-[0-9]{8}-[0-9]{6}$'
    or p_category is null
    or p_category not in (
      'abusiveLanguage', 'discriminationOrSexual', 'personalInformation',
      'threatOrSelfHarm', 'rmtOrFraud', 'spam', 'other'
    )
    or p_channel_id is null
    or char_length(p_channel_id) not between 1 and 128
    or p_target_message is null
    or jsonb_typeof(p_target_message) <> 'object'
    or octet_length(p_target_message::text) > 2048
    or p_context_before is null
    or jsonb_typeof(p_context_before) <> 'array'
    or jsonb_array_length(p_context_before) > 5
    or octet_length(p_context_before::text) > 10240
    or p_context_after is null
    or jsonb_typeof(p_context_after) <> 'array'
    or jsonb_array_length(p_context_after) > 5
    or octet_length(p_context_after::text) > 10240
    or p_reported_at is null
  then
    raise exception using errcode = '22023', message = 'INVALID_CHAT_REPORT_INPUT';
  end if;

  -- 自分自身の投稿を自分で通報させない(自演・嫌がらせの誤検知源を先に断つ)。
  if p_reporter_account_id = p_sender_account_id then
    return jsonb_build_object('state', 'invalid');
  end if;

  -- accountの実在確認はFK違反(23503)の未捕捉例外にせず、fail closedで応答を分ける
  -- （support_ticketのsubmit_support_ticketと同じ理由）。
  if not exists (select 1 from public.account where account_id = p_reporter_account_id)
    or not exists (select 1 from public.account where account_id = p_sender_account_id)
  then
    return jsonb_build_object('state', 'invalid');
  end if;

  begin
    insert into public.chat_report (
      receipt_id, reporter_account_id, sender_account_id, category, channel_id,
      target_message, context_before, context_after, reported_at
    )
    values (
      p_receipt_id, p_reporter_account_id, p_sender_account_id, p_category, p_channel_id,
      p_target_message, p_context_before, p_context_after, p_reported_at
    )
    returning * into v_report;
  exception
    when unique_violation then
      -- receipt_idの衝突は呼び出し側(controller)が新しいIDで再送する(support_ticketと同じ)。
      return jsonb_build_object('state', 'receipt_conflict');
  end;

  return jsonb_build_object(
    'state', 'created',
    'report_id', v_report.report_id,
    'receipt_id', v_report.receipt_id,
    'reported_at', v_report.reported_at
  );
end;
$$;

revoke all on function public.submit_chat_report(
  uuid, uuid, text, text, text, jsonb, jsonb, jsonb, timestamptz
) from public, anon, authenticated, service_role;
grant execute on function public.submit_chat_report(
  uuid, uuid, text, text, text, jsonb, jsonb, jsonb, timestamptz
) to service_role;
