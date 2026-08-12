-- OLG-209/210: NPCシングルカード店の購入側(SYSTEM_SHOP → account)。
-- 仕様: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 6.6「NPCシングルカード店」
--
-- 在庫は実在するcard_instanceだけで構成する(在庫切れ時に発行しない)。OLG-208の売却で
-- account → SYSTEM_SHOP/SYSTEM_STOCKへ移した個体が、そのままここでの購入在庫になる
-- (二重管理しない)。SYSTEM_SEED(初期安全在庫の運営投入)とSELLABLE/ARCHIVEの目標在庫
-- 超過分の退避は未実装 — 現状の在庫源はプレイヤー売却のみで、G2βの規模では
-- 安全在庫が無くても致命的ではないため次回増分へ回す(要フォローアップ)。
--
-- 買い占め対策(仕様6.6): 1アカウント・同一oracle_idにつき直近7日間で合計5個体まで。
-- npc_market_orderへ書いた行だけを集計元にする(独立した増分カウンタは持たない)ため、
-- 上限判定は常にその時点の実際の成立注文から再集計される。
--
-- P7のプレイヤー交換を開放する前に「購入成立から168時間はプレイヤー交換へ出せない」制約が要る
-- (仕様6.6)。専用列は持たず、npc_market_order.instance_id×created_atの最新行から
-- 「今 < created_at + 168時間」を都度判定できるようにしておく(このタスクの外、G7で使う)。
--
-- lock順序(デッドロック回避のため常に固定): account×oracle guard行 → card_instance行 → bp_wallet行。
-- OLG-208(売却)が使うnpc_buyback_global_guard/npc_buyback_account_guardとは別のテーブルなので、
-- 同一account内で売却と購入が並行しても異なるテーブル同士のロックは循環しない。

create table public.npc_market_account_oracle_guard (
  account_id uuid not null references public.account (account_id) on delete cascade,
  oracle_id text not null,
  constraint npc_market_account_oracle_guard_oracle_id_format check (
    oracle_id ~ '^[1-9][0-9]*-[A-Z][0-9]{3}$'
  ),
  primary key (account_id, oracle_id)
);

comment on table public.npc_market_account_oracle_guard is
  'One row per (account, oracle) pair lazily created on first purchase attempt: lock target so buy_card_instance_from_npc can serialize that pair''s rolling 7-day purchase cap check (for update).';

alter table public.npc_market_account_oracle_guard enable row level security;
revoke all on table public.npc_market_account_oracle_guard from public, anon, authenticated, service_role;
grant select on table public.npc_market_account_oracle_guard to service_role;

create table public.npc_market_order (
  reference_id text primary key,
  account_id uuid not null references public.account (account_id),
  idempotency_key text not null,
  instance_id uuid not null references public.card_instance (instance_id),
  printing_id text not null,
  oracle_id text not null,
  price_bp integer not null,
  event_id bigint not null,
  balance_after bigint not null,
  created_at timestamptz not null default statement_timestamp(),
  constraint npc_market_order_idempotency_key_format check (
    idempotency_key ~ '^[A-Za-z0-9_-]{1,128}$'
  ),
  constraint npc_market_order_printing_id_format check (
    printing_id ~ '^[1-9][0-9]*-[A-Z][0-9]{3}-[A-Z]{1,3}$'
  ),
  constraint npc_market_order_oracle_id_format check (oracle_id ~ '^[1-9][0-9]*-[A-Z][0-9]{3}$'),
  constraint npc_market_order_price_bp_positive check (price_bp > 0),
  constraint npc_market_order_balance_after_non_negative check (balance_after >= 0),
  constraint npc_market_order_account_idempotency_unique unique (account_id, idempotency_key)
);

comment on table public.npc_market_order is
  'One settled row per successful NPC single-card purchase (OLG-210). The same reference_id is used as ownership_event.reference_id and bp_ledger.reference_id/idempotency_key. The rolling 7-day account+oracle purchase cap (spec 6.6) and the future G7 168h npc_purchase_trade_lock_until check both read this table directly rather than a separately incremented counter/column, so a request that fails before this insert never consumes budget and a resold-then-rebought instance always reflects its latest purchase.';

alter table public.npc_market_order enable row level security;
revoke all on table public.npc_market_order from public, anon, authenticated, service_role;
grant select on table public.npc_market_order to service_role;

create index npc_market_order_account_oracle_created_idx
  on public.npc_market_order (account_id, oracle_id, created_at);
create index npc_market_order_instance_created_idx
  on public.npc_market_order (instance_id, created_at desc);

create or replace function public.buy_card_instance_from_npc(
  p_account_id uuid,
  p_printing_id text,
  p_oracle_id text,
  p_price_bp integer,
  p_reference_id text,
  p_idempotency_key text,
  p_account_oracle_window_days integer,
  p_account_oracle_cap integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing public.npc_market_order%rowtype;
  v_window_start timestamptz;
  v_recent_count integer;
  v_instance public.card_instance%rowtype;
  v_previous_hash bytea;
  v_preimage text;
  v_event_hash bytea;
  v_event_id bigint;
  v_wallet public.bp_wallet%rowtype;
  v_new_balance bigint;
begin
  if p_account_id is null
    or p_printing_id is null
    or p_printing_id !~ '^[1-9][0-9]*-[A-Z][0-9]{3}-[A-Z]{1,3}$'
    or p_oracle_id is null
    or p_oracle_id !~ '^[1-9][0-9]*-[A-Z][0-9]{3}$'
    or p_price_bp is null
    or p_price_bp <= 0
    or p_reference_id is null
    or char_length(p_reference_id) not between 1 and 128
    or p_idempotency_key is null
    or p_idempotency_key !~ '^[A-Za-z0-9_-]{1,128}$'
    or p_account_oracle_window_days is null
    or p_account_oracle_window_days <= 0
    or p_account_oracle_cap is null
    or p_account_oracle_cap < 0  -- 0は「この窓では追加購入不可」の正当な値として許容する
  then
    raise exception using errcode = '22023', message = 'NPC_MARKET_PURCHASE_INPUT_INVALID';
  end if;

  select * into v_existing from public.npc_market_order where reference_id = p_reference_id;
  if found then
    if v_existing.account_id <> p_account_id
      or v_existing.idempotency_key <> p_idempotency_key
      or v_existing.printing_id <> p_printing_id
      or v_existing.oracle_id <> p_oracle_id
      or v_existing.price_bp <> p_price_bp
    then
      raise exception using errcode = '22023', message = 'NPC_MARKET_ORDER_CONFLICT';
    end if;
    return jsonb_build_object(
      'state', 'replay',
      'instance_id', v_existing.instance_id,
      'balance_after', v_existing.balance_after
    );
  end if;

  -- lock順序: account×oracle guard → card_instance → bp_wallet。常にこの順で取ることでdeadlockを避ける。
  insert into public.npc_market_account_oracle_guard (account_id, oracle_id)
    values (p_account_id, p_oracle_id)
    on conflict (account_id, oracle_id) do nothing;
  perform 1 from public.npc_market_account_oracle_guard
   where account_id = p_account_id and oracle_id = p_oracle_id
   for update;

  v_window_start := statement_timestamp() - (p_account_oracle_window_days || ' days')::interval;

  select count(*) into v_recent_count
    from public.npc_market_order
   where account_id = p_account_id and oracle_id = p_oracle_id and created_at >= v_window_start;
  if v_recent_count + 1 > p_account_oracle_cap then
    return jsonb_build_object('state', 'account_oracle_purchase_cap_exceeded', 'bought_recently', v_recent_count);
  end if;

  -- 販売可能な在庫個体(SYSTEM_SHOP名義・SYSTEM_STOCK)を、古い個体から機械的に1枚選ぶ
  -- (仕様6.6「entered_stock_atが古い個体から」。ここでのcreated_atはSYSTEM_STOCKへの
  -- 入庫そのものではなく個体自体の生成時刻だが、公開シリアルの若い順=概ね入庫が古い順として扱う)。
  select * into v_instance
    from public.card_instance
   where printing_id = p_printing_id
     and current_owner_type = 'SYSTEM_SHOP'
     and state = 'SYSTEM_STOCK'
   order by created_at asc, public_serial_no asc
   limit 1
   for update;

  if not found then
    return jsonb_build_object('state', 'no_stock');
  end if;

  select event_hash into v_previous_hash
    from public.ownership_event
   where instance_id = v_instance.instance_id
   order by event_id desc
   limit 1;

  v_preimage := 'bravers-ownership-event-v1' || chr(31)
    || v_instance.instance_id::text || chr(31)
    || 'SYSTEM_SHOP' || chr(31) || '' || chr(31)
    || 'ACCOUNT' || chr(31) || p_account_id::text || chr(31)
    || 'NPC_MARKET_PURCHASE' || chr(31) || 'NPC_MARKET_PURCHASE' || chr(31) || p_reference_id || chr(31)
    || 'ACCOUNT' || chr(31) || coalesce(encode(v_previous_hash, 'hex'), '');
  v_event_hash := sha256(convert_to(v_preimage, 'UTF8'));

  insert into public.ownership_event (
    instance_id, from_owner_type, from_account_id, to_owner_type, to_account_id,
    reason, reference_type, reference_id, actor_type, previous_hash, event_hash
  ) values (
    v_instance.instance_id, 'SYSTEM_SHOP', null, 'ACCOUNT', p_account_id,
    'NPC_MARKET_PURCHASE', 'NPC_MARKET_PURCHASE', p_reference_id, 'ACCOUNT', v_previous_hash, v_event_hash
  )
  returning event_id into v_event_id;

  update public.card_instance
     set current_owner_type = 'ACCOUNT',
         current_owner_account_id = p_account_id,
         state = 'AVAILABLE',
         version = version + 1
   where instance_id = v_instance.instance_id;

  select * into v_wallet from public.bp_wallet where account_id = p_account_id for update;
  if not found then
    raise exception using errcode = '22023', message = 'BP_WALLET_NOT_FOUND';
  end if;
  if v_wallet.balance < p_price_bp then
    return jsonb_build_object('state', 'insufficient_balance', 'balance', v_wallet.balance);
  end if;
  v_new_balance := v_wallet.balance - p_price_bp;

  update public.bp_wallet
     set balance = v_new_balance, updated_at = statement_timestamp()
   where account_id = p_account_id;

  insert into public.bp_ledger (
    account_id, delta, balance_after, reason, reference_type, reference_id, idempotency_key
  ) values (
    p_account_id, -p_price_bp, v_new_balance, 'NPC_MARKET_PURCHASE', 'NPC_MARKET_PURCHASE', p_reference_id, p_idempotency_key
  );

  insert into public.npc_market_order (
    reference_id, account_id, idempotency_key, instance_id, printing_id, oracle_id,
    price_bp, event_id, balance_after
  ) values (
    p_reference_id, p_account_id, p_idempotency_key, v_instance.instance_id, p_printing_id, p_oracle_id,
    p_price_bp, v_event_id, v_new_balance
  );

  return jsonb_build_object(
    'state', 'settled',
    'instance_id', v_instance.instance_id,
    'balance_after', v_new_balance
  );
end;
$$;

revoke all on function public.buy_card_instance_from_npc(
  uuid, text, text, integer, text, text, integer, integer
) from public, anon, authenticated;
grant execute on function public.buy_card_instance_from_npc(
  uuid, text, text, integer, text, text, integer, integer
) to service_role;
