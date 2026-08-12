-- OLG-406 残り: 管理画面キュー分離（設計3.5「プレイヤー通報とは別キューにし、管理画面で状態と
-- 対応履歴を管理する」）。この増分で扱うのは一覧・状態遷移・対応履歴(support_audit)まで。
-- 返信スレッド(support_message)は`20260811090000_support_tickets.sql`のコメント通り別増分のまま残す。
--
-- support_ticket自体はData APIから直接read/writeできない(前migrationでrevoke済み)ため、
-- 管理画面は限定RPC経由でしか読み書きできない。RPC呼び出し元(server/src/http/
-- supportAdminAccessController.ts)はセッションcookieを使わず、`serviceStatusAccessController.ts`
-- と同じ縮小範囲の判断で固定bearer token(`SUPPORT_TICKET_ADMIN_TOKEN`)だけを見る。

create table public.support_audit (
  audit_id bigint generated always as identity primary key,
  ticket_id uuid not null references public.support_ticket (ticket_id) on delete cascade,
  previous_status text not null,
  new_status text not null,
  note text,
  changed_at timestamptz not null default statement_timestamp(),
  constraint support_audit_previous_status check (
    previous_status in ('open', 'in_progress', 'resolved', 'closed')
  ),
  constraint support_audit_new_status check (
    new_status in ('open', 'in_progress', 'resolved', 'closed')
  ),
  -- 無変化の更新は監査ログを汚さないよう呼び出し元(update_support_ticket_status)が挿入自体を
  -- skipする。この制約は「挿入されたなら必ず実際の変化」を保証するための二重チェック。
  constraint support_audit_status_changed check (previous_status <> new_status),
  constraint support_audit_note_length check (note is null or char_length(note) <= 500)
);

comment on table public.support_audit is
  'Append-only status-change history for the support_ticket admin queue (design 3.5). Reply thread (support_message) is a separate future increment.';

create index support_audit_ticket_idx on public.support_audit (ticket_id, changed_at);

alter table public.support_audit enable row level security;
revoke all on table public.support_audit from public, anon, authenticated, service_role;

-- 一覧: status絞り込み・submitted_atのcursor pagination(降順)。件数はcontroller側で1〜100に丸めるが、
-- RPC自身もfail-closedで同じ範囲を検査する(clientを信用しない、他RPCと同じ方針)。
create or replace function public.list_support_tickets(
  p_status text,
  p_before timestamptz,
  p_limit int
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_status is not null and p_status not in ('open', 'in_progress', 'resolved', 'closed') then
    raise exception using errcode = '22023', message = 'INVALID_SUPPORT_TICKET_ADMIN_QUERY';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 100 then
    raise exception using errcode = '22023', message = 'INVALID_SUPPORT_TICKET_ADMIN_QUERY';
  end if;

  return coalesce(
    (
      select jsonb_agg(
        jsonb_build_object(
          'ticket_id', page.ticket_id,
          'receipt_id', page.receipt_id,
          'category', page.category,
          'kind', page.kind,
          'status', page.status,
          'body', page.body,
          'submitted_at', page.submitted_at
        )
        order by page.submitted_at desc
      )
      from (
        select ticket_id, receipt_id, category, kind, status, body, submitted_at
        from public.support_ticket
        where queue = 'support'
          and (p_status is null or status = p_status)
          and (p_before is null or submitted_at < p_before)
        order by submitted_at desc
        limit p_limit
      ) page
    ),
    '[]'::jsonb
  );
end;
$$;

revoke all on function public.list_support_tickets(text, timestamptz, int)
  from public, anon, authenticated, service_role;
grant execute on function public.list_support_tickets(text, timestamptz, int) to service_role;

-- 状態遷移: open/in_progress/resolved/closedの間は自由に遷移できる(遷移グラフの制約は今は持たない、
-- 運用者の裁量)。実際に値が変わった時だけsupport_auditへ1行残す(無変化の連打で監査ログが
-- 埋まらないようにする)。
create or replace function public.update_support_ticket_status(
  p_ticket_id uuid,
  p_status text,
  p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_previous_status text;
begin
  if p_ticket_id is null
    or p_status is null
    or p_status not in ('open', 'in_progress', 'resolved', 'closed')
    or (p_note is not null and char_length(p_note) > 500)
  then
    raise exception using errcode = '22023', message = 'INVALID_SUPPORT_TICKET_ADMIN_STATUS_UPDATE';
  end if;

  select status into v_previous_status
  from public.support_ticket
  where ticket_id = p_ticket_id and queue = 'support'
  for update;

  if not found then
    return jsonb_build_object('state', 'not_found');
  end if;

  if v_previous_status <> p_status then
    update public.support_ticket
    set status = p_status
    where ticket_id = p_ticket_id;

    insert into public.support_audit (ticket_id, previous_status, new_status, note)
    values (p_ticket_id, v_previous_status, p_status, p_note);
  end if;

  return jsonb_build_object('state', 'updated', 'ticket_id', p_ticket_id, 'status', p_status);
end;
$$;

revoke all on function public.update_support_ticket_status(uuid, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.update_support_ticket_status(uuid, text, text) to service_role;
