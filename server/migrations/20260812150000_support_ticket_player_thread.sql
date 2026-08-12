-- OLG-406 残り: player側の返信スレッド閲覧・追記の入口。
-- `20260811110000_support_tickets.sql`のsupport_ticket.account_idを使い、受付番号(receipt_id)から
-- ticket_idを引きつつ所有者確認を1RPCで済ませる。存在するが他人のticketでも`not_found`として返し、
-- 総当たりでreceipt_idの実在を探索されても情報を漏らさない(supabaseSessionStore.tsの
-- lookupOpaqueSessionTokenと同じfail-closedの考え方)。
--
-- メッセージ本体の一覧/投稿は`20260812140000_support_ticket_messages.sql`の
-- `list_support_messages`/`submit_support_message`をそのまま使う(ticket_idさえ分かれば
-- sender='player'で呼べる、テーブル定義はこの増分より前からplayerを許容済み)。

create or replace function public.get_support_ticket_by_receipt(
  p_account_id uuid,
  p_receipt_id text
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ticket_id uuid;
begin
  if p_account_id is null or p_receipt_id is null or p_receipt_id !~ '^SUP-[0-9]{8}-[0-9]{6}$' then
    raise exception using errcode = '22023', message = 'INVALID_SUPPORT_TICKET_LOOKUP';
  end if;

  select ticket_id into v_ticket_id
  from public.support_ticket
  where receipt_id = p_receipt_id and account_id = p_account_id and queue = 'support';

  if v_ticket_id is null then
    return jsonb_build_object('state', 'not_found');
  end if;

  return jsonb_build_object('state', 'found', 'ticket_id', v_ticket_id);
end;
$$;

revoke all on function public.get_support_ticket_by_receipt(uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.get_support_ticket_by_receipt(uuid, text) to service_role;
