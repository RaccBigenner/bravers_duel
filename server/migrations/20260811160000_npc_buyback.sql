-- OLG-208: NPC固定買取(カードを運営NPCへ固定価格で売却する)。
-- 仕様: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 6.5「カード売却」/6.6「NPCシングルカード店」
--
-- 売却は「account所有・AVAILABLE・非onboarding_bound」の個体を1枚、
-- OLG-200の`transfer_card_instance`/`record_bp_transaction`と同じ形の追記型台帳
-- (ownership_event/bp_ledger)へ`NPC_BUYBACK`理由で書き込みつつ、日次上限を
-- 同一transaction内でfor updateし直列化・再検査する。
--
-- 排出テーブル(OLG-204)と違い外部の乱数(CSPRNG)を挟まないため、reserve/finalizeの
-- 2段構えは不要で、`sell_card_instance_to_npc`1回のRPC呼び出しだけで完結する
-- (個体移転・BP付与・日次上限判定を単一transactionで確定する)。
--
-- 日次の境界は「DB時刻をJSTへ変換し04:00で区切る営業日」(仕様6.6)。
-- npc_buyback_orderへ書いた行だけを集計元にする(独立した増分カウンタは持たない)ため、
-- 上限判定は常にその営業日の実際の成立行から再集計される。
--
-- lock順序(デッドロック回避のため常に固定): 全体guard行 → account guard行 → card_instance行。

create table public.npc_buyback_global_guard (
  id boolean primary key default true,
  constraint npc_buyback_global_guard_singleton check (id)
);

comment on table public.npc_buyback_global_guard is
  'Single-row lock target so sell_card_instance_to_npc can serialize the global daily budget check (for update) without a dedicated running-total column.';

insert into public.npc_buyback_global_guard (id) values (true);

alter table public.npc_buyback_global_guard enable row level security;
revoke all on table public.npc_buyback_global_guard from public, anon, authenticated, service_role;
grant select on table public.npc_buyback_global_guard to service_role;

create table public.npc_buyback_account_guard (
  account_id uuid primary key references public.account (account_id) on delete cascade
);

comment on table public.npc_buyback_account_guard is
  'One row per account: lock target so sell_card_instance_to_npc can serialize that account''s daily budget/oracle-count check (for update). Lazily created on first sell attempt.';

alter table public.npc_buyback_account_guard enable row level security;
revoke all on table public.npc_buyback_account_guard from public, anon, authenticated, service_role;
grant select on table public.npc_buyback_account_guard to service_role;

create table public.npc_buyback_order (
  reference_id text primary key,
  account_id uuid not null references public.account (account_id),
  idempotency_key text not null,
  instance_id uuid not null references public.card_instance (instance_id),
  printing_id text not null,
  oracle_id text not null,
  price_bp integer not null,
  business_day date not null,
  event_id bigint not null,
  balance_after bigint not null,
  created_at timestamptz not null default statement_timestamp(),
  constraint npc_buyback_order_idempotency_key_format check (
    idempotency_key ~ '^[A-Za-z0-9_-]{1,128}$'
  ),
  constraint npc_buyback_order_printing_id_format check (
    printing_id ~ '^[1-9][0-9]*-[A-Z][0-9]{3}-[A-Z]{1,3}$'
  ),
  constraint npc_buyback_order_oracle_id_format check (oracle_id ~ '^[1-9][0-9]*-[A-Z][0-9]{3}$'),
  constraint npc_buyback_order_price_bp_positive check (price_bp > 0),
  constraint npc_buyback_order_balance_after_non_negative check (balance_after >= 0),
  constraint npc_buyback_order_account_idempotency_unique unique (account_id, idempotency_key)
);

comment on table public.npc_buyback_order is
  'One settled row per successful NPC buyback (OLG-208). The same reference_id is used as ownership_event.reference_id and bp_ledger.reference_id/idempotency_key, so a row here always corresponds to exactly one completed transfer+BP grant. Daily account/oracle/global totals are recomputed by summing this table for the current business_day — never a separately incremented counter, so a request that fails before this insert never consumes budget.';
comment on column public.npc_buyback_order.business_day is
  'JST calendar day of the 04:00 JST-bounded business day this sale counts toward (now() converted to JST, minus 4 hours, truncated to date). Never derived from client-supplied time.';

alter table public.npc_buyback_order enable row level security;
revoke all on table public.npc_buyback_order from public, anon, authenticated, service_role;
grant select on table public.npc_buyback_order to service_role;

create index npc_buyback_order_account_day_idx
  on public.npc_buyback_order (account_id, business_day);
create index npc_buyback_order_account_oracle_day_idx
  on public.npc_buyback_order (account_id, oracle_id, business_day);
create index npc_buyback_order_global_day_idx
  on public.npc_buyback_order (business_day);

create or replace function public.sell_card_instance_to_npc(
  p_account_id uuid,
  p_printing_id text,
  p_oracle_id text,
  p_price_bp integer,
  p_reference_id text,
  p_idempotency_key text,
  p_account_daily_cap_bp integer,
  p_account_daily_oracle_cap integer,
  p_global_daily_cap_bp integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing public.npc_buyback_order%rowtype;
  v_business_day date;
  v_account_total_bp bigint;
  v_oracle_count integer;
  v_global_total_bp bigint;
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
    or p_account_daily_cap_bp is null
    or p_account_daily_cap_bp <= 0
    or p_account_daily_oracle_cap is null
    or p_account_daily_oracle_cap < 0  -- 0は「本日はこのoracleを追加で買取不可」の正当な値として許容する
    or p_global_daily_cap_bp is null
    or p_global_daily_cap_bp <= 0
  then
    raise exception using errcode = '22023', message = 'NPC_BUYBACK_INPUT_INVALID';
  end if;

  select * into v_existing from public.npc_buyback_order where reference_id = p_reference_id;
  if found then
    if v_existing.account_id <> p_account_id
      or v_existing.idempotency_key <> p_idempotency_key
      or v_existing.printing_id <> p_printing_id
      or v_existing.oracle_id <> p_oracle_id
      or v_existing.price_bp <> p_price_bp
    then
      raise exception using errcode = '22023', message = 'NPC_BUYBACK_ORDER_CONFLICT';
    end if;
    return jsonb_build_object(
      'state', 'replay',
      'instance_id', v_existing.instance_id,
      'balance_after', v_existing.balance_after
    );
  end if;

  -- lock順序: 全体guard → accountguard → card_instance行。常にこの順で取ることでdeadlockを避ける。
  perform 1 from public.npc_buyback_global_guard for update;

  insert into public.npc_buyback_account_guard (account_id) values (p_account_id)
    on conflict (account_id) do nothing;
  perform 1 from public.npc_buyback_account_guard where account_id = p_account_id for update;

  -- 営業日はDB時刻をJSTへ変換し04:00を境界に切り替える。アプリ/クライアント時計は使わない(仕様6.6)。
  v_business_day := ((statement_timestamp() at time zone 'Asia/Tokyo') - interval '4 hours')::date;

  select coalesce(sum(price_bp), 0) into v_account_total_bp
    from public.npc_buyback_order
   where account_id = p_account_id and business_day = v_business_day;
  if v_account_total_bp + p_price_bp > p_account_daily_cap_bp then
    return jsonb_build_object(
      'state', 'account_daily_cap_exceeded',
      'remaining_bp', greatest(p_account_daily_cap_bp - v_account_total_bp, 0)
    );
  end if;

  select count(*) into v_oracle_count
    from public.npc_buyback_order
   where account_id = p_account_id and oracle_id = p_oracle_id and business_day = v_business_day;
  if v_oracle_count + 1 > p_account_daily_oracle_cap then
    return jsonb_build_object('state', 'account_oracle_cap_exceeded', 'sold_today', v_oracle_count);
  end if;

  select coalesce(sum(price_bp), 0) into v_global_total_bp
    from public.npc_buyback_order
   where business_day = v_business_day;
  if v_global_total_bp + p_price_bp > p_global_daily_cap_bp then
    return jsonb_build_object('state', 'global_daily_cap_exceeded');
  end if;

  -- 売却可能な個体(自分名義・AVAILABLE・onboarding_bound=STARTER_FREEでない)を1枚選ぶ。
  -- 個体番号を選ばせず古い個体から機械的に選ぶ(購入時の在庫割当てと対称)。
  select * into v_instance
    from public.card_instance
   where printing_id = p_printing_id
     and current_owner_type = 'ACCOUNT'
     and current_owner_account_id = p_account_id
     and state = 'AVAILABLE'
     and obtained_via <> 'STARTER_FREE'
   order by created_at asc, public_serial_no asc
   limit 1
   for update;

  if not found then
    return jsonb_build_object('state', 'no_sellable_instance');
  end if;

  select event_hash into v_previous_hash
    from public.ownership_event
   where instance_id = v_instance.instance_id
   order by event_id desc
   limit 1;

  v_preimage := 'bravers-ownership-event-v1' || chr(31)
    || v_instance.instance_id::text || chr(31)
    || 'ACCOUNT' || chr(31) || p_account_id::text || chr(31)
    || 'SYSTEM_SHOP' || chr(31) || '' || chr(31)
    || 'NPC_BUYBACK' || chr(31) || 'NPC_BUYBACK' || chr(31) || p_reference_id || chr(31)
    || 'ACCOUNT' || chr(31) || coalesce(encode(v_previous_hash, 'hex'), '');
  v_event_hash := sha256(convert_to(v_preimage, 'UTF8'));

  insert into public.ownership_event (
    instance_id, from_owner_type, from_account_id, to_owner_type, to_account_id,
    reason, reference_type, reference_id, actor_type, previous_hash, event_hash
  ) values (
    v_instance.instance_id, 'ACCOUNT', p_account_id, 'SYSTEM_SHOP', null,
    'NPC_BUYBACK', 'NPC_BUYBACK', p_reference_id, 'ACCOUNT', v_previous_hash, v_event_hash
  )
  returning event_id into v_event_id;

  update public.card_instance
     set current_owner_type = 'SYSTEM_SHOP',
         current_owner_account_id = null,
         state = 'SYSTEM_STOCK',
         version = version + 1
   where instance_id = v_instance.instance_id;

  select * into v_wallet from public.bp_wallet where account_id = p_account_id for update;
  if not found then
    raise exception using errcode = '22023', message = 'BP_WALLET_NOT_FOUND';
  end if;
  v_new_balance := v_wallet.balance + p_price_bp;

  update public.bp_wallet
     set balance = v_new_balance, updated_at = statement_timestamp()
   where account_id = p_account_id;

  insert into public.bp_ledger (
    account_id, delta, balance_after, reason, reference_type, reference_id, idempotency_key
  ) values (
    p_account_id, p_price_bp, v_new_balance, 'NPC_BUYBACK', 'NPC_BUYBACK', p_reference_id, p_idempotency_key
  );

  insert into public.npc_buyback_order (
    reference_id, account_id, idempotency_key, instance_id, printing_id, oracle_id,
    price_bp, business_day, event_id, balance_after
  ) values (
    p_reference_id, p_account_id, p_idempotency_key, v_instance.instance_id, p_printing_id, p_oracle_id,
    p_price_bp, v_business_day, v_event_id, v_new_balance
  );

  return jsonb_build_object(
    'state', 'settled',
    'instance_id', v_instance.instance_id,
    'balance_after', v_new_balance
  );
end;
$$;

revoke all on function public.sell_card_instance_to_npc(
  uuid, text, text, integer, text, text, integer, integer, integer
) from public, anon, authenticated;
grant execute on function public.sell_card_instance_to_npc(
  uuid, text, text, integer, text, text, integer, integer, integer
) to service_role;
