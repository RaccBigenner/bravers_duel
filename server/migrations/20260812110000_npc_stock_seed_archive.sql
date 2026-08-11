-- OLG-209残り: SYSTEM_SEED(安全在庫補充)監査ログとSELLABLE/ARCHIVE在庫振り分けのDB配線。
-- 仕様: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 6.6「在庫と個体移転」1021〜1029行。
-- 純粋ロジック(何を・どれだけ動かすか)はengine/src/npcBuyback.tsのplanSystemSeedBatch/
-- planDailyStockAdjustmentが既に持つ(commit 40e4deb)。ここはそれをDBへ反映する薄い配線。
--
-- 設計判断:
-- - card_instance.stateへ新しい値`SYSTEM_STOCK_ARCHIVE`を追加する(既存の`SYSTEM_STOCK`は
--   「販売中(SELLABLE)」のまま維持し、リネームしない — buy_card_instance_from_npc
--   (20260811170000_npc_market_purchase.sql)が`state = 'SYSTEM_STOCK'`を在庫源として
--   参照しており、リネームすると無関係の変更が波及するため)。
-- - `issue_card_instance`/`transfer_card_instance`(20260807140000_ownership_bp_ledger.sql)は
--   SYSTEM_SHOP所有者に許すstateをplpgsql本体へ直書きしているため、この2関数を
--   `create or replace`し直し、`SYSTEM_STOCK_ARCHIVE`を許可リストへ加える
--   (シグネチャは不変なのでcreate or replaceで安全に差し替えられる)。
-- - SYSTEM_SEED batchの発行はOLG-200の`issue_card_instance`をそのまま
--   obtained_via='SYSTEM_SEED'・state='SYSTEM_STOCK'で呼ぶだけで足りるため、専用RPCは作らない。
-- - SELLABLE→ARCHIVE/ARCHIVE→SELLABLEの状態遷移もOLG-200の`transfer_card_instance`を
--   (SYSTEM_SHOP→SYSTEM_SHOP、state違い)で呼ぶだけで足りる。
-- - 汎用の運営監査ログ`admin_audit_log`を新設する。SYSTEM_SEED batch・日次振り分けの
--   どちらも「何を・誰が・なぜ」を1行で残す。書込みは`record_admin_audit_log`RPC経由のみ
--   (直接INSERT不可、他のOLG-200テーブルと同じ形)。

create table public.admin_audit_log (
  audit_id bigint generated always as identity primary key,
  action text not null,
  actor text not null,
  reason text not null,
  reference_type text not null,
  reference_id text not null,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default statement_timestamp(),
  constraint admin_audit_log_action_format check (action ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  constraint admin_audit_log_actor_length check (char_length(actor) between 1 and 128),
  constraint admin_audit_log_reason_length check (char_length(reason) between 1 and 1000),
  constraint admin_audit_log_reference_type_format check (reference_type ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  constraint admin_audit_log_reference_id_length check (char_length(reference_id) between 1 and 128),
  constraint admin_audit_log_reference_unique unique (reference_type, reference_id)
);

comment on table public.admin_audit_log is
  'One row per administrative/system operation that needs a "what/who/why" trail (SYSTEM_SEED batches, daily SELLABLE/ARCHIVE stock adjustments, and future admin actions). Append-only, never updated/deleted. reference_type+reference_id gives idempotent replay the same way ownership_event/bp_ledger do.';
comment on column public.admin_audit_log.actor is
  'Free-text identifier of who approved/triggered the action (approver name/handle for manual ops, a fixed system identifier like SYSTEM_CRON for scheduled jobs). Not a foreign key: admin operators are not necessarily accounts.';
comment on column public.admin_audit_log.detail is
  'Action-specific structured payload (e.g. printing_id/quantity for SYSTEM_SEED, instance id lists for stock adjustment). Never personal data of players.';

alter table public.admin_audit_log enable row level security;
revoke all on table public.admin_audit_log from public, anon, authenticated, service_role;
grant select on table public.admin_audit_log to service_role;

create index admin_audit_log_action_created_idx
  on public.admin_audit_log (action, created_at);

create or replace function public.record_admin_audit_log(
  p_action text,
  p_actor text,
  p_reason text,
  p_reference_type text,
  p_reference_id text,
  p_detail jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing public.admin_audit_log%rowtype;
  v_detail jsonb;
begin
  v_detail := coalesce(p_detail, '{}'::jsonb);
  if p_action is null
    or p_action !~ '^[A-Z][A-Z0-9_]{0,63}$'
    or p_actor is null
    or char_length(p_actor) not between 1 and 128
    or p_reason is null
    or char_length(p_reason) not between 1 and 1000
    or p_reference_type is null
    or p_reference_type !~ '^[A-Z][A-Z0-9_]{0,63}$'
    or p_reference_id is null
    or char_length(p_reference_id) not between 1 and 128
    or jsonb_typeof(v_detail) <> 'object'
  then
    raise exception using errcode = '22023', message = 'ADMIN_AUDIT_LOG_INPUT_INVALID';
  end if;

  select * into v_existing
    from public.admin_audit_log
   where reference_type = p_reference_type and reference_id = p_reference_id;
  if found then
    if v_existing.action = p_action
      and v_existing.actor = p_actor
      and v_existing.reason = p_reason
      and v_existing.detail = v_detail
    then
      return jsonb_build_object('state', 'replay', 'audit_id', v_existing.audit_id);
    end if;
    raise exception using errcode = '22023', message = 'ADMIN_AUDIT_LOG_CONFLICT';
  end if;

  insert into public.admin_audit_log (action, actor, reason, reference_type, reference_id, detail)
  values (p_action, p_actor, p_reason, p_reference_type, p_reference_id, v_detail)
  returning * into v_existing;

  return jsonb_build_object('state', 'recorded', 'audit_id', v_existing.audit_id);
end;
$$;

revoke all on function public.record_admin_audit_log(text, text, text, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.record_admin_audit_log(text, text, text, text, text, jsonb)
  to service_role;

-- card_instance.stateへSYSTEM_STOCK_ARCHIVEを追加する。
alter table public.card_instance drop constraint card_instance_state_valid;
alter table public.card_instance add constraint card_instance_state_valid check (
  state in (
    'AVAILABLE', 'TRADE_ESCROW', 'MATCH_LOCKED', 'SYSTEM_STOCK', 'SYSTEM_STOCK_ARCHIVE', 'FROZEN', 'REVOKED'
  )
);

alter table public.card_instance drop constraint card_instance_owner_state_pairing;
alter table public.card_instance add constraint card_instance_owner_state_pairing check (
  (
    current_owner_type = 'ACCOUNT'
    and state in ('AVAILABLE', 'TRADE_ESCROW', 'MATCH_LOCKED', 'FROZEN', 'REVOKED')
  )
  or (
    current_owner_type = 'SYSTEM_SHOP'
    and state in ('SYSTEM_STOCK', 'SYSTEM_STOCK_ARCHIVE', 'FROZEN', 'REVOKED')
  )
);

comment on column public.card_instance.state is
  'SYSTEM_SHOP owner: SYSTEM_STOCK = purchasable NPC stock (buy_card_instance_from_npc reads exactly this state), SYSTEM_STOCK_ARCHIVE = target-stock overflow parked out of the purchase pool (OLG-209 daily SELLABLE/ARCHIVE adjustment). Never a separate table — archived instances stay in card_instance so ownership_event history is unbroken.';

-- issue_card_instance: SYSTEM_SHOP所有者に許すstateへSYSTEM_STOCK_ARCHIVEを追加(シグネチャ不変)。
create or replace function public.issue_card_instance(
  p_instance_id uuid,
  p_printing_id text,
  p_owner_type text,
  p_owner_account_id uuid,
  p_state text,
  p_finish text,
  p_obtained_via text,
  p_obtained_reference_id text,
  p_actor_type text,
  p_reason text,
  p_reference_type text,
  p_reference_id text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing public.card_instance%rowtype;
  v_preimage text;
  v_event_hash bytea;
begin
  if p_instance_id is null
    or p_printing_id is null
    or p_printing_id !~ '^[1-9][0-9]*-[A-Z][0-9]{3}-[A-Z]{1,3}$'
    or p_owner_type is null
    or p_owner_type not in ('ACCOUNT', 'SYSTEM_SHOP')
    or (p_owner_type = 'ACCOUNT' and p_owner_account_id is null)
    or (p_owner_type = 'SYSTEM_SHOP' and p_owner_account_id is not null)
    or p_state is null
    or (p_owner_type = 'ACCOUNT' and p_state not in ('AVAILABLE', 'FROZEN', 'REVOKED'))
    or (
      p_owner_type = 'SYSTEM_SHOP'
      and p_state not in ('SYSTEM_STOCK', 'SYSTEM_STOCK_ARCHIVE', 'FROZEN', 'REVOKED')
    )
    or p_finish is null
    or p_finish !~ '^[A-Z][A-Z0-9_]{0,31}$'
    or p_obtained_via is null
    or p_obtained_via !~ '^[A-Z][A-Z0-9_]{0,63}$'
    or p_obtained_reference_id is null
    or char_length(p_obtained_reference_id) not between 1 and 128
    or p_actor_type is null
    or p_actor_type not in ('SYSTEM', 'ACCOUNT')
    or p_reason is null
    or p_reason !~ '^[A-Z][A-Z0-9_]{0,63}$'
    or p_reference_type is null
    or p_reference_type !~ '^[A-Z][A-Z0-9_]{0,63}$'
    or p_reference_id is null
    or char_length(p_reference_id) not between 1 and 128
  then
    raise exception using errcode = '22023', message = 'CARD_INSTANCE_ISSUE_INPUT_INVALID';
  end if;

  select * into v_existing from public.card_instance where instance_id = p_instance_id;
  if found then
    if v_existing.printing_id = p_printing_id
      and v_existing.current_owner_type = p_owner_type
      and v_existing.current_owner_account_id is not distinct from p_owner_account_id
      and v_existing.state = p_state
      and v_existing.finish = p_finish
      and v_existing.obtained_via = p_obtained_via
      and v_existing.obtained_reference_id = p_obtained_reference_id
    then
      return jsonb_build_object(
        'state', 'replay',
        'instance_id', v_existing.instance_id,
        'public_serial_no', v_existing.public_serial_no,
        'version', v_existing.version
      );
    end if;
    raise exception using errcode = '22023', message = 'CARD_INSTANCE_ISSUE_CONFLICT';
  end if;

  v_preimage := 'bravers-ownership-event-v1' || chr(31)
    || p_instance_id::text || chr(31)
    || 'NONE' || chr(31) || '' || chr(31)
    || p_owner_type || chr(31) || coalesce(p_owner_account_id::text, '') || chr(31)
    || p_reason || chr(31) || p_reference_type || chr(31) || p_reference_id || chr(31)
    || p_actor_type;
  v_event_hash := sha256(convert_to(v_preimage, 'UTF8'));

  begin
    insert into public.card_instance (
      instance_id, printing_id, current_owner_type, current_owner_account_id,
      state, finish, obtained_via, obtained_reference_id
    ) values (
      p_instance_id, p_printing_id, p_owner_type, p_owner_account_id,
      p_state, p_finish, p_obtained_via, p_obtained_reference_id
    );
  exception when unique_violation then
    -- 同じinstance_idを同時発行しようとした別transactionが先に勝った。
    select * into v_existing from public.card_instance where instance_id = p_instance_id;
    if found
      and v_existing.printing_id = p_printing_id
      and v_existing.current_owner_type = p_owner_type
      and v_existing.current_owner_account_id is not distinct from p_owner_account_id
      and v_existing.state = p_state
      and v_existing.finish = p_finish
      and v_existing.obtained_via = p_obtained_via
      and v_existing.obtained_reference_id = p_obtained_reference_id
    then
      return jsonb_build_object(
        'state', 'replay',
        'instance_id', v_existing.instance_id,
        'public_serial_no', v_existing.public_serial_no,
        'version', v_existing.version
      );
    end if;
    raise exception using errcode = '22023', message = 'CARD_INSTANCE_ISSUE_CONFLICT';
  end;

  insert into public.ownership_event (
    instance_id, from_owner_type, from_account_id, to_owner_type, to_account_id,
    reason, reference_type, reference_id, actor_type, previous_hash, event_hash
  ) values (
    p_instance_id, 'NONE', null, p_owner_type, p_owner_account_id,
    p_reason, p_reference_type, p_reference_id, p_actor_type, null, v_event_hash
  );

  select * into v_existing from public.card_instance where instance_id = p_instance_id;
  return jsonb_build_object(
    'state', 'issued',
    'instance_id', v_existing.instance_id,
    'public_serial_no', v_existing.public_serial_no,
    'version', v_existing.version
  );
end;
$$;

revoke all on function public.issue_card_instance(
  uuid, text, text, uuid, text, text, text, text, text, text, text, text
) from public, anon, authenticated;
grant execute on function public.issue_card_instance(
  uuid, text, text, uuid, text, text, text, text, text, text, text, text
) to service_role;

-- transfer_card_instance: SYSTEM_SHOP行き先stateへSYSTEM_STOCK_ARCHIVEを追加(シグネチャ不変)。
-- SYSTEM_SHOP→SYSTEM_SHOP(所有者不変、state違い)の遷移も既存のowner一致検査でそのまま扱える。
create or replace function public.transfer_card_instance(
  p_instance_id uuid,
  p_expected_owner_type text,
  p_expected_owner_account_id uuid,
  p_expected_state text,
  p_to_owner_type text,
  p_to_owner_account_id uuid,
  p_to_state text,
  p_actor_type text,
  p_reason text,
  p_reference_type text,
  p_reference_id text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_instance public.card_instance%rowtype;
  v_existing_event public.ownership_event%rowtype;
  v_previous_hash bytea;
  v_preimage text;
  v_event_hash bytea;
  v_event_id bigint;
begin
  if p_instance_id is null
    or p_expected_owner_type is null
    or p_expected_owner_type not in ('ACCOUNT', 'SYSTEM_SHOP')
    or (p_expected_owner_type = 'ACCOUNT' and p_expected_owner_account_id is null)
    or (p_expected_owner_type = 'SYSTEM_SHOP' and p_expected_owner_account_id is not null)
    or p_expected_state is null
    or p_to_owner_type is null
    or p_to_owner_type not in ('ACCOUNT', 'SYSTEM_SHOP')
    or (p_to_owner_type = 'ACCOUNT' and p_to_owner_account_id is null)
    or (p_to_owner_type = 'SYSTEM_SHOP' and p_to_owner_account_id is not null)
    or p_to_state is null
    or (
      p_to_owner_type = 'ACCOUNT'
      and p_to_state not in ('AVAILABLE', 'TRADE_ESCROW', 'MATCH_LOCKED', 'FROZEN', 'REVOKED')
    )
    or (
      p_to_owner_type = 'SYSTEM_SHOP'
      and p_to_state not in ('SYSTEM_STOCK', 'SYSTEM_STOCK_ARCHIVE', 'FROZEN', 'REVOKED')
    )
    or p_actor_type is null
    or p_actor_type not in ('SYSTEM', 'ACCOUNT')
    or p_reason is null
    or p_reason !~ '^[A-Z][A-Z0-9_]{0,63}$'
    or p_reference_type is null
    or p_reference_type !~ '^[A-Z][A-Z0-9_]{0,63}$'
    or p_reference_id is null
    or char_length(p_reference_id) not between 1 and 128
  then
    raise exception using errcode = '22023', message = 'OWNERSHIP_TRANSFER_INPUT_INVALID';
  end if;

  select * into v_instance from public.card_instance where instance_id = p_instance_id for update;
  if not found then
    raise exception using errcode = '22023', message = 'CARD_INSTANCE_NOT_FOUND';
  end if;

  select * into v_existing_event
    from public.ownership_event
   where instance_id = p_instance_id
     and reference_type = p_reference_type
     and reference_id = p_reference_id;

  if found then
    if v_existing_event.from_owner_type = p_expected_owner_type
      and v_existing_event.from_account_id is not distinct from p_expected_owner_account_id
      and v_existing_event.to_owner_type = p_to_owner_type
      and v_existing_event.to_account_id is not distinct from p_to_owner_account_id
      and v_existing_event.reason = p_reason
      and v_existing_event.actor_type = p_actor_type
    then
      return jsonb_build_object(
        'state', 'replay',
        'instance_id', v_instance.instance_id,
        'owner_type', v_instance.current_owner_type,
        'owner_account_id', v_instance.current_owner_account_id,
        'instance_state', v_instance.state,
        'version', v_instance.version,
        'event_id', v_existing_event.event_id
      );
    end if;
    raise exception using errcode = '22023', message = 'OWNERSHIP_TRANSFER_CONFLICT';
  end if;

  if v_instance.current_owner_type <> p_expected_owner_type
    or v_instance.current_owner_account_id is distinct from p_expected_owner_account_id
    or v_instance.state <> p_expected_state
  then
    -- 期待していた現在値と実際の現在値がずれている（別取引が先に成立した等）。
    -- fail closedで何も適用せず、呼出側に再quote/再検査させる。
    return jsonb_build_object(
      'state', 'state_mismatch',
      'instance_id', v_instance.instance_id,
      'owner_type', v_instance.current_owner_type,
      'owner_account_id', v_instance.current_owner_account_id,
      'instance_state', v_instance.state,
      'version', v_instance.version
    );
  end if;

  select event_hash into v_previous_hash
    from public.ownership_event
   where instance_id = p_instance_id
   order by event_id desc
   limit 1;

  v_preimage := 'bravers-ownership-event-v1' || chr(31)
    || p_instance_id::text || chr(31)
    || p_expected_owner_type || chr(31) || coalesce(p_expected_owner_account_id::text, '') || chr(31)
    || p_to_owner_type || chr(31) || coalesce(p_to_owner_account_id::text, '') || chr(31)
    || p_reason || chr(31) || p_reference_type || chr(31) || p_reference_id || chr(31)
    || p_actor_type || chr(31) || coalesce(encode(v_previous_hash, 'hex'), '');
  v_event_hash := sha256(convert_to(v_preimage, 'UTF8'));

  insert into public.ownership_event (
    instance_id, from_owner_type, from_account_id, to_owner_type, to_account_id,
    reason, reference_type, reference_id, actor_type, previous_hash, event_hash
  ) values (
    p_instance_id, p_expected_owner_type, p_expected_owner_account_id, p_to_owner_type, p_to_owner_account_id,
    p_reason, p_reference_type, p_reference_id, p_actor_type, v_previous_hash, v_event_hash
  )
  returning event_id into v_event_id;

  update public.card_instance
     set current_owner_type = p_to_owner_type,
         current_owner_account_id = p_to_owner_account_id,
         state = p_to_state,
         version = version + 1
   where instance_id = p_instance_id
  returning * into v_instance;

  return jsonb_build_object(
    'state', 'transferred',
    'instance_id', v_instance.instance_id,
    'owner_type', v_instance.current_owner_type,
    'owner_account_id', v_instance.current_owner_account_id,
    'instance_state', v_instance.state,
    'version', v_instance.version,
    'event_id', v_event_id
  );
end;
$$;

revoke all on function public.transfer_card_instance(
  uuid, text, uuid, text, text, uuid, text, text, text, text, text
) from public, anon, authenticated;
grant execute on function public.transfer_card_instance(
  uuid, text, uuid, text, text, uuid, text, text, text, text, text
) to service_role;
