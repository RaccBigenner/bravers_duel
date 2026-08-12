-- OLG-406 残り: 返信スレッド（設計3.5・2327行「問い合わせ | support_ticket, support_message,
-- support_audit」）。`20260811110000_support_tickets.sql`のコメント通り別増分として追加する。
--
-- support_ticket同様Data APIから直接read/writeできない(revoke済み)ため、限定RPC経由のみ。
-- `supportAdminAccessController.ts`(固定bearer token)から使う想定で、この増分では運用者の返信
-- だけを配線する(プレイヤー側の閲覧/追記導線は別増分)。senderをcheck制約に残しておき、
-- 将来player側を足すときにテーブル定義を変えずに済むようにする。

create table public.support_message (
  message_id bigint generated always as identity primary key,
  ticket_id uuid not null references public.support_ticket (ticket_id) on delete cascade,
  sender text not null,
  body text not null,
  created_at timestamptz not null default statement_timestamp(),
  constraint support_message_sender check (sender in ('admin', 'player')),
  constraint support_message_body_length check (char_length(body) between 1 and 2000)
);

comment on table public.support_message is
  'Reply thread for support_ticket (design 3.5). This increment wires the admin side only; player-visible reading/posting is a separate future increment.';

create index support_message_ticket_idx on public.support_message (ticket_id, created_at);

alter table public.support_message enable row level security;
revoke all on table public.support_message from public, anon, authenticated, service_role;

-- 一覧: 指定ticketの全メッセージを古い順で返す。ticket自体がqueue='support'でなければ空配列
-- (存在しないticket_idを渡されても例外にせず、呼び出し側がnot_found相当として扱えるようにする)。
create or replace function public.list_support_messages(
  p_ticket_id uuid
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_ticket_id is null then
    raise exception using errcode = '22023', message = 'INVALID_SUPPORT_MESSAGE_QUERY';
  end if;

  if not exists (
    select 1 from public.support_ticket where ticket_id = p_ticket_id and queue = 'support'
  ) then
    return jsonb_build_object('state', 'not_found');
  end if;

  return jsonb_build_object(
    'state', 'ok',
    'messages', coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'message_id', m.message_id,
            'sender', m.sender,
            'body', m.body,
            'created_at', m.created_at
          )
          order by m.created_at asc, m.message_id asc
        )
        from public.support_message m
        where m.ticket_id = p_ticket_id
      ),
      '[]'::jsonb
    )
  );
end;
$$;

revoke all on function public.list_support_messages(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.list_support_messages(uuid) to service_role;

-- 送信: p_senderは呼び出し元(controller)が固定する('admin' or 'player')。clientが自称できる値を
-- そのまま入れない(supportAdminAccessController.tsは常に'admin'を渡す)。
create or replace function public.submit_support_message(
  p_ticket_id uuid,
  p_sender text,
  p_body text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_message public.support_message%rowtype;
begin
  if p_ticket_id is null
    or p_sender is null
    or p_sender not in ('admin', 'player')
    or p_body is null
    or char_length(p_body) not between 1 and 2000
  then
    raise exception using errcode = '22023', message = 'INVALID_SUPPORT_MESSAGE_INPUT';
  end if;

  if not exists (
    select 1 from public.support_ticket where ticket_id = p_ticket_id and queue = 'support'
  ) then
    return jsonb_build_object('state', 'not_found');
  end if;

  insert into public.support_message (ticket_id, sender, body)
  values (p_ticket_id, p_sender, p_body)
  returning * into v_message;

  return jsonb_build_object(
    'state', 'created',
    'message_id', v_message.message_id,
    'ticket_id', v_message.ticket_id,
    'sender', v_message.sender,
    'body', v_message.body,
    'created_at', v_message.created_at
  );
end;
$$;

revoke all on function public.submit_support_message(uuid, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.submit_support_message(uuid, text, text) to service_role;
