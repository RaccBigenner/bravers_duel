-- OLG-200: 所持カード個体とBPの追記型台帳（P2 Collection Closed Betaの基盤）。
-- 過去行を更新/削除しない。現在値はcard_instance/bp_walletへ投影し、
-- 書込みは常にownership_event/bp_ledgerへの追記と同一transactionで行う。
-- instance発行/lockの業務ロジック（starter/pack/match lock等）はOLG-201以降が担い、
-- ここではどのOLG項目からも共有できる汎用台帳primitiveだけを提供する。
-- (2026-08-12修正: 下のlock tableは明示transaction外だと
-- "LOCK TABLE can only be used in transaction blocks"でmigration自体が失敗するため、
-- ファイル全体を明示begin/commitで包む。)
begin;

create table public.card_instance (
  instance_id uuid primary key,
  printing_id text not null,
  public_serial_no bigint generated always as identity,
  current_owner_type text not null,
  current_owner_account_id uuid references public.account (account_id),
  state text not null,
  finish text not null default 'STANDARD',
  obtained_via text not null,
  obtained_reference_id text not null,
  created_at timestamptz not null default statement_timestamp(),
  version bigint not null default 1,
  constraint card_instance_printing_id_format check (
    printing_id ~ '^[1-9][0-9]*-[A-Z][0-9]{3}-[A-Z]{1,3}$'
  ),
  constraint card_instance_owner_type_valid check (
    current_owner_type in ('ACCOUNT', 'SYSTEM_SHOP')
  ),
  constraint card_instance_state_valid check (
    state in ('AVAILABLE', 'TRADE_ESCROW', 'MATCH_LOCKED', 'SYSTEM_STOCK', 'FROZEN', 'REVOKED')
  ),
  constraint card_instance_owner_account_pairing check (
    (current_owner_type = 'ACCOUNT' and current_owner_account_id is not null)
    or (current_owner_type = 'SYSTEM_SHOP' and current_owner_account_id is null)
  ),
  constraint card_instance_owner_state_pairing check (
    (
      current_owner_type = 'ACCOUNT'
      and state in ('AVAILABLE', 'TRADE_ESCROW', 'MATCH_LOCKED', 'FROZEN', 'REVOKED')
    )
    or (current_owner_type = 'SYSTEM_SHOP' and state in ('SYSTEM_STOCK', 'FROZEN', 'REVOKED'))
  ),
  constraint card_instance_finish_format check (finish ~ '^[A-Z][A-Z0-9_]{0,31}$'),
  constraint card_instance_obtained_via_format check (obtained_via ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  constraint card_instance_obtained_reference_id_format check (
    char_length(obtained_reference_id) between 1 and 128
  ),
  constraint card_instance_public_serial_no_unique unique (public_serial_no),
  constraint card_instance_version_positive check (version >= 1)
);

comment on table public.card_instance is
  'One row per owned physical-equivalent card copy. current_owner_*/state is a projection kept in sync with ownership_event inside the same transaction.';
comment on column public.card_instance.public_serial_no is
  'Player-facing #000123 style serial. Never expose instance_id (UUID) to clients.';
comment on column public.card_instance.current_owner_account_id is
  'Null when current_owner_type is SYSTEM_SHOP. Never reused as a system-owner placeholder account.';

create index card_instance_owner_idx
  on public.card_instance (current_owner_account_id, state)
  where current_owner_type = 'ACCOUNT';

create index card_instance_printing_state_idx
  on public.card_instance (printing_id, state);

create table public.ownership_event (
  event_id bigint generated always as identity primary key,
  instance_id uuid not null references public.card_instance (instance_id),
  from_owner_type text not null,
  from_account_id uuid references public.account (account_id),
  to_owner_type text not null,
  to_account_id uuid references public.account (account_id),
  reason text not null,
  reference_type text not null,
  reference_id text not null,
  actor_type text not null,
  created_at timestamptz not null default statement_timestamp(),
  previous_hash bytea,
  event_hash bytea not null,
  constraint ownership_event_from_owner_type_valid check (
    from_owner_type in ('ACCOUNT', 'SYSTEM_SHOP', 'NONE')
  ),
  constraint ownership_event_to_owner_type_valid check (
    to_owner_type in ('ACCOUNT', 'SYSTEM_SHOP')
  ),
  constraint ownership_event_from_account_pairing check (
    (from_owner_type = 'ACCOUNT' and from_account_id is not null)
    or (from_owner_type <> 'ACCOUNT' and from_account_id is null)
  ),
  constraint ownership_event_to_account_pairing check (
    (to_owner_type = 'ACCOUNT' and to_account_id is not null)
    or (to_owner_type = 'SYSTEM_SHOP' and to_account_id is null)
  ),
  constraint ownership_event_actor_type_valid check (actor_type in ('SYSTEM', 'ACCOUNT')),
  constraint ownership_event_reason_format check (reason ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  constraint ownership_event_reference_type_format check (
    reference_type ~ '^[A-Z][A-Z0-9_]{0,63}$'
  ),
  constraint ownership_event_reference_id_format check (
    char_length(reference_id) between 1 and 128
  ),
  constraint ownership_event_hash_length check (
    (previous_hash is null or octet_length(previous_hash) = 32)
    and octet_length(event_hash) = 32
  ),
  -- 同じinstance×referenceの再送を同じ結果へ収束させる（OLG-210等の注文再送の土台）。
  constraint ownership_event_idempotent_reference unique (instance_id, reference_type, reference_id)
);

comment on table public.ownership_event is
  'Append-only per-instance custody chain. Never update or delete a row; corrections are compensating events.';
comment on column public.ownership_event.previous_hash is
  'event_hash of the prior event for the same instance_id, null only for the genesis (NONE -> *) event.';

create index ownership_event_instance_idx
  on public.ownership_event (instance_id, event_id);

create table public.bp_wallet (
  account_id uuid primary key references public.account (account_id) on delete cascade,
  balance bigint not null default 0,
  updated_at timestamptz not null default statement_timestamp(),
  constraint bp_wallet_balance_non_negative check (balance >= 0)
);

comment on table public.bp_wallet is
  'Fast-read BP balance projection kept in sync with bp_ledger inside the same transaction.';

create table public.bp_ledger (
  transaction_id bigint generated always as identity primary key,
  account_id uuid not null references public.account (account_id),
  delta bigint not null,
  balance_after bigint not null,
  reason text not null,
  reference_type text not null,
  reference_id text not null,
  idempotency_key text not null,
  created_at timestamptz not null default statement_timestamp(),
  constraint bp_ledger_delta_nonzero check (delta <> 0),
  constraint bp_ledger_balance_after_non_negative check (balance_after >= 0),
  constraint bp_ledger_reason_format check (reason ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  constraint bp_ledger_reference_type_format check (reference_type ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  constraint bp_ledger_reference_id_format check (char_length(reference_id) between 1 and 128),
  constraint bp_ledger_idempotency_key_format check (idempotency_key ~ '^[A-Za-z0-9_-]{1,128}$'),
  constraint bp_ledger_idempotency_key_unique unique (idempotency_key)
);

comment on table public.bp_ledger is
  'Append-only BP delta history. idempotency_key must already encode the account so a caller bug that reuses a key across accounts is rejected, not silently double-applied.';
comment on column public.account.retention_protected is
  'True for purchased/owned value, starter recipients, linked identities, or any account that must survive cleanup. Any code path that grants a bp_ledger row or card_instance to a guest account must set this in the same transaction, or OLG-116 cleanup will hit the bp_ledger/card_instance foreign key instead of skipping cleanly.';

create index bp_ledger_account_idx
  on public.bp_ledger (account_id, created_at);

alter table public.card_instance enable row level security;
alter table public.ownership_event enable row level security;
alter table public.bp_wallet enable row level security;
alter table public.bp_ledger enable row level security;

revoke all on table public.card_instance from public, anon, authenticated, service_role;
revoke all on table public.ownership_event from public, anon, authenticated, service_role;
revoke all on table public.bp_wallet from public, anon, authenticated, service_role;
revoke all on table public.bp_ledger from public, anon, authenticated, service_role;

grant select on table public.card_instance to service_role;
grant select on table public.ownership_event to service_role;
grant select on table public.bp_wallet to service_role;
grant select on table public.bp_ledger to service_role;

-- accountと同じtransactionでwalletを1行必ず作る。既存accountも同じmigration transactionでbackfillする。
create function public.handle_new_account_bp_wallet()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.bp_wallet (account_id) values (new.account_id);
  return new;
end;
$$;

revoke all on function public.handle_new_account_bp_wallet()
  from public, anon, authenticated, service_role;

lock table public.account in share row exclusive mode;

insert into public.bp_wallet (account_id)
select account.account_id
from public.account as account;

create trigger on_account_created_create_bp_wallet
  after insert on public.account
  for each row execute function public.handle_new_account_bp_wallet();

-- 新規instanceを1件発行し、NONE -> owner の genesis ownership_eventを同一transactionで積む。
-- instance_idは呼出側が事前に生成する（server生成CSPRNG値、OLG-123のbattleCardIdとは無関係）。
-- 同じinstance_idの再送は、内容が完全一致すれば'replay'を返し、不一致なら例外でfail closedにする。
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
    or (p_owner_type = 'SYSTEM_SHOP' and p_state not in ('SYSTEM_STOCK', 'FROZEN', 'REVOKED'))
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

-- 既存instanceの所有権/stateを1件だけ移転する。expected_*と現在値が一致した時だけfromから積む。
-- 同一instanceの並行呼出しはcard_instance行lockで完全に直列化するため、
-- reference再送のidempotency判定はlock取得後に行える（TOCTOUなし）。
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
    or (p_to_owner_type = 'SYSTEM_SHOP' and p_to_state not in ('SYSTEM_STOCK', 'FROZEN', 'REVOKED'))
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

-- BP残高へ1件のdeltaを原子的に反映する。idempotency_keyは呼出側がaccountを含めて生成し、
-- 別accountからの誤った再利用も一致比較でconflictとしてfail closedにする。
create or replace function public.record_bp_transaction(
  p_account_id uuid,
  p_delta bigint,
  p_reason text,
  p_reference_type text,
  p_reference_id text,
  p_idempotency_key text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_wallet public.bp_wallet%rowtype;
  v_existing public.bp_ledger%rowtype;
  v_new_balance bigint;
  v_transaction_id bigint;
begin
  if p_account_id is null
    or p_delta is null
    or p_delta = 0
    or p_reason is null
    or p_reason !~ '^[A-Z][A-Z0-9_]{0,63}$'
    or p_reference_type is null
    or p_reference_type !~ '^[A-Z][A-Z0-9_]{0,63}$'
    or p_reference_id is null
    or char_length(p_reference_id) not between 1 and 128
    or p_idempotency_key is null
    or p_idempotency_key !~ '^[A-Za-z0-9_-]{1,128}$'
  then
    raise exception using errcode = '22023', message = 'BP_LEDGER_INPUT_INVALID';
  end if;

  select * into v_existing from public.bp_ledger where idempotency_key = p_idempotency_key;
  if found then
    if v_existing.account_id = p_account_id
      and v_existing.delta = p_delta
      and v_existing.reason = p_reason
      and v_existing.reference_type = p_reference_type
      and v_existing.reference_id = p_reference_id
    then
      return jsonb_build_object(
        'state', 'replay',
        'transaction_id', v_existing.transaction_id,
        'balance_after', v_existing.balance_after
      );
    end if;
    raise exception using errcode = '22023', message = 'BP_LEDGER_CONFLICT';
  end if;

  select * into v_wallet from public.bp_wallet where account_id = p_account_id for update;
  if not found then
    raise exception using errcode = '22023', message = 'BP_WALLET_NOT_FOUND';
  end if;

  v_new_balance := v_wallet.balance + p_delta;
  if v_new_balance < 0 then
    return jsonb_build_object('state', 'insufficient_balance', 'balance', v_wallet.balance);
  end if;

  begin
    insert into public.bp_ledger (
      account_id, delta, balance_after, reason, reference_type, reference_id, idempotency_key
    ) values (
      p_account_id, p_delta, v_new_balance, p_reason, p_reference_type, p_reference_id, p_idempotency_key
    )
    returning transaction_id into v_transaction_id;
  exception when unique_violation then
    -- 同じidempotency_keyを同時に使おうとした別transactionが先に勝った。
    select * into v_existing from public.bp_ledger where idempotency_key = p_idempotency_key;
    if found
      and v_existing.account_id = p_account_id
      and v_existing.delta = p_delta
      and v_existing.reason = p_reason
      and v_existing.reference_type = p_reference_type
      and v_existing.reference_id = p_reference_id
    then
      return jsonb_build_object(
        'state', 'replay',
        'transaction_id', v_existing.transaction_id,
        'balance_after', v_existing.balance_after
      );
    end if;
    raise exception using errcode = '22023', message = 'BP_LEDGER_CONFLICT';
  end;

  update public.bp_wallet
     set balance = v_new_balance, updated_at = statement_timestamp()
   where account_id = p_account_id;

  return jsonb_build_object(
    'state', 'recorded',
    'transaction_id', v_transaction_id,
    'balance_after', v_new_balance
  );
end;
$$;

revoke all on function public.record_bp_transaction(uuid, bigint, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.record_bp_transaction(uuid, bigint, text, text, text, text)
  to service_role;

commit;
