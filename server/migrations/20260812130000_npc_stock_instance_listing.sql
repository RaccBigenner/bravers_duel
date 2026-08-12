-- OLG-209残り: 毎日04:00 JST日次振り分け(runDailyStockAdjustment, server/src/ledger/npcStockOps.ts)は
-- 「sellable/archiveの実個体一覧を受け取るだけで自分では引かない」設計(20260812110000のコメント参照)。
-- cronがそのリストをDBから引くための読み取り専用RPCをここで追加する。
--
-- 設計判断:
-- - card_instanceへのData API直接readはservice_roleにも与えない(他のOLG-200テーブルと同じ、
--   全ての読み書きをRPC経由にしてクエリ形状を1か所に固定する)。
-- - 1 printingId分の在庫一覧だけを返す(全printingId分をまとめて返すと応答が肥大化し、
--   npm.ownershipBpLedgerStore.tsのMAX_RPC_RESPONSE_LENGTHにも収まらなくなるため、
--   呼び出し側がprintingIdごとにcronのループで呼ぶ設計にする)。
-- - 個体が「今のstateに入った時刻」はcard_instance自身に列を持たない
--   (状態遷移は必ずownership_eventへ追記されるため、そちらを正とする)。
--   対象instance_idごとに直近のownership_event.created_atを1件引く。

create or replace function public.list_npc_stock_instances(p_printing_id text)
returns table (instance_id uuid, state text, entered_at timestamptz)
language sql
security definer
set search_path = ''
as $$
  select
    ci.instance_id,
    ci.state,
    coalesce(oe.created_at, ci.created_at) as entered_at
  from public.card_instance ci
  left join lateral (
    select created_at
      from public.ownership_event
     where instance_id = ci.instance_id
     order by event_id desc
     limit 1
  ) oe on true
  where p_printing_id is not null
    and p_printing_id ~ '^[1-9][0-9]*-[A-Z][0-9]{3}-[A-Z]{1,3}$'
    and ci.printing_id = p_printing_id
    and ci.current_owner_type = 'SYSTEM_SHOP'
    and ci.state in ('SYSTEM_STOCK', 'SYSTEM_STOCK_ARCHIVE')
  order by entered_at asc, ci.instance_id asc;
$$;

revoke all on function public.list_npc_stock_instances(text) from public, anon, authenticated;
grant execute on function public.list_npc_stock_instances(text) to service_role;
