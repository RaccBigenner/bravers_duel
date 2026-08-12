-- OLG-406: 問い合わせ・意見（設計3.5）の受付。
-- 返信スレッド(support_message)・管理画面監査(support_audit)は設計3.5/2327行に列挙されているが、
-- ここでは送信→受付番号発行までを動かす最小の受け皿(support_ticket)だけを作る（別増分で追加）。
-- プレイヤー通報（block/report、G5 OLG-500系）とはキューも管理画面も別（設計3.5）。
create table public.support_ticket (
  ticket_id uuid primary key default gen_random_uuid(),
  receipt_id text not null unique,
  account_id uuid not null references public.account (account_id) on delete cascade,
  category text not null,
  kind text not null,
  body text not null,
  diagnostics jsonb not null default '{}'::jsonb,
  queue text not null default 'support',
  status text not null default 'open',
  submitted_at timestamptz not null default statement_timestamp(),
  constraint support_ticket_receipt_id_format check (
    receipt_id ~ '^SUP-[0-9]{8}-[0-9]{6}$'
  ),
  constraint support_ticket_category check (
    category in ('bug', 'rule', 'balance', 'ui', 'account', 'match_trade', 'request', 'other')
  ),
  constraint support_ticket_kind check (
    kind in ('response_required', 'feedback_only')
  ),
  constraint support_ticket_queue check (queue = 'support'),
  constraint support_ticket_status check (
    status in ('open', 'in_progress', 'resolved', 'closed')
  ),
  constraint support_ticket_body_length check (
    char_length(body) between 1 and 4000
  ),
  constraint support_ticket_diagnostics_shape check (
    jsonb_typeof(diagnostics) = 'object'
    and octet_length(diagnostics::text) <= 4096
  )
);

comment on table public.support_ticket is
  'Player support/feedback submissions (design 3.5). Separate queue from block/report (G5 OLG-500).';
comment on column public.support_ticket.receipt_id is
  'SUP-YYYYMMDD-###### shown to the player after submission. Controller regenerates on collision.';
comment on column public.support_ticket.queue is
  'Always "support". Kept as an explicit column (not just a constant) so a future shared inbox view can union queues.';

create index support_ticket_account_idx
  on public.support_ticket (account_id, submitted_at);
create index support_ticket_queue_status_idx
  on public.support_ticket (queue, status, submitted_at);

alter table public.support_ticket enable row level security;

-- ゲームデータは必ずWorker APIを通す（他migrationと同じ方針）。Data APIからの直接
-- read/write権限を明示的に外し、限定RPCだけをservice_roleへ許可する。
revoke all on table public.support_ticket from public, anon, authenticated, service_role;

create or replace function public.submit_support_ticket(
  p_account_id uuid,
  p_receipt_id text,
  p_category text,
  p_kind text,
  p_body text,
  p_diagnostics jsonb,
  p_submitted_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ticket public.support_ticket%rowtype;
begin
  if p_account_id is null
    or p_receipt_id is null
    or p_receipt_id !~ '^SUP-[0-9]{8}-[0-9]{6}$'
    or p_category is null
    or p_category not in ('bug', 'rule', 'balance', 'ui', 'account', 'match_trade', 'request', 'other')
    or p_kind is null
    or p_kind not in ('response_required', 'feedback_only')
    or p_body is null
    or char_length(p_body) not between 1 and 4000
    or p_diagnostics is null
    or jsonb_typeof(p_diagnostics) <> 'object'
    or octet_length(p_diagnostics::text) > 4096
    or p_submitted_at is null
  then
    raise exception using errcode = '22023', message = 'INVALID_SUPPORT_TICKET_INPUT';
  end if;

  -- accountの実在確認はFK違反(23503)の未捕捉例外にせず、fail closedで応答を分ける
  -- （secure_sessions.sqlのcomplete_guest_app_sessionと同じ理由）。
  if not exists (select 1 from public.account where account_id = p_account_id) then
    return jsonb_build_object('state', 'invalid');
  end if;

  begin
    insert into public.support_ticket (
      receipt_id, account_id, category, kind, body, diagnostics, submitted_at
    )
    values (
      p_receipt_id, p_account_id, p_category, p_kind, p_body, p_diagnostics, p_submitted_at
    )
    returning * into v_ticket;
  exception
    when unique_violation then
      -- receipt_idの衝突は呼び出し側(controller)が新しいIDで再送する。
      return jsonb_build_object('state', 'receipt_conflict');
  end;

  return jsonb_build_object(
    'state', 'created',
    'ticket_id', v_ticket.ticket_id,
    'receipt_id', v_ticket.receipt_id,
    'submitted_at', v_ticket.submitted_at
  );
end;
$$;

revoke all on function public.submit_support_ticket(uuid, text, text, text, text, jsonb, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.submit_support_ticket(uuid, text, text, text, text, jsonb, timestamptz)
  to service_role;
