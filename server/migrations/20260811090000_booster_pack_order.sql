-- OLG-204: ブースター開封(150 BP)の天井(pity) counterと、抽選結果を再送安全にするorder台帳。
-- 排出テーブル・天井state machineそのものはengine/src/boosterPack.ts(版付きpack_definition)が持ち、
-- ここは「今のcounterはいくつか」「このorderは何が出たか」だけを永続化する。
-- BP減算はOLG-200のrecord_bp_transactionを、card_instance発行は同じくissue_card_instanceを
-- server側(server/src/ledger/boosterIssuance.ts)から個別に呼ぶ。ここでは1トランザクションに
-- できない複数RPC呼び出しの間でも二重に天井を進めたり、抽選をやり直したりしないための
-- reserve→finalizeの2段構えだけを持つ。
--
-- reserve_pack_order: 今のcounterを読み、この注文が NORMAL/PITY のどちらかを固定してreserved行を作る。
--   ここではcounterを更新しない(実際に何が出たかがまだ決まっていないため)。
-- finalize_pack_order: server側でengineのdrawBoosterPack()を実行した結果を渡し、
--   reserve時点のcounterのままなら(CAS)結果を確定してcounterを更新する。他のorderが
--   先にcounterを進めていた場合はstale_pity_stateを返し、呼び出し側はreserveからやり直す。
--   charge(BP減算)はfinalizeの外、server側でこの前後に行う。

create table public.pack_pity_counter (
  account_id uuid primary key references public.account (account_id) on delete cascade,
  counter integer not null default 0,
  updated_at timestamptz not null default statement_timestamp(),
  constraint pack_pity_counter_non_negative check (counter >= 0)
);

comment on table public.pack_pity_counter is
  'One row per account: packs opened since the last natural or guaranteed SR-or-above pull (OLG-204 pity counter). Only finalize_pack_order mutates counter, via compare-and-set against the reserving order''s pity_counter_before.';

alter table public.pack_pity_counter enable row level security;

revoke all on table public.pack_pity_counter from public, anon, authenticated, service_role;
grant select on table public.pack_pity_counter to service_role;

-- PostgreSQLのCHECK制約は式の中にサブクエリ(select ... from ...)を直接書けない
-- ("cannot use subquery in check constraint")。配列の各要素を検査するには関数へ包む必要がある
-- (関数呼び出し自体は制約式としては単なる関数呼び出しであり、中身がsubqueryでも許可される)。
create or replace function public.pack_order_valid_printing_ids(ids text[])
returns boolean
language sql
immutable
as $$
  select ids is null or coalesce(
    bool_and(printing_id ~ '^[1-9][0-9]*-[A-Z][0-9]{3}-[A-Z]{1,3}$'),
    true
  )
  from unnest(ids) as printing_id;
$$;

create table public.pack_order (
  reference_id text primary key,
  account_id uuid not null references public.account (account_id),
  idempotency_key text not null,
  pack_definition_id text not null,
  pack_definition_version integer not null,
  pity_counter_before integer not null,
  pity_state text not null,
  status text not null default 'reserved',
  drawn_printing_ids text[],
  pity_counter_after integer,
  created_at timestamptz not null default statement_timestamp(),
  finalized_at timestamptz,
  constraint pack_order_idempotency_key_format check (idempotency_key ~ '^[A-Za-z0-9_-]{1,128}$'),
  constraint pack_order_pack_definition_id_format check (pack_definition_id ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  constraint pack_order_pack_definition_version_positive check (pack_definition_version >= 1),
  constraint pack_order_pity_counter_before_non_negative check (pity_counter_before >= 0),
  constraint pack_order_pity_state_valid check (pity_state in ('NORMAL', 'PITY')),
  constraint pack_order_status_valid check (status in ('reserved', 'drawn')),
  constraint pack_order_account_idempotency_unique unique (account_id, idempotency_key),
  constraint pack_order_drawn_consistency check (
    (
      status = 'reserved'
      and drawn_printing_ids is null
      and pity_counter_after is null
      and finalized_at is null
    )
    or (
      status = 'drawn'
      and drawn_printing_ids is not null
      and array_length(drawn_printing_ids, 1) = 5
      and pity_counter_after is not null
      and pity_counter_after >= 0
      and finalized_at is not null
    )
  ),
  constraint pack_order_drawn_printing_ids_format check (
    public.pack_order_valid_printing_ids(drawn_printing_ids)
  )
);

comment on table public.pack_order is
  'One row per booster order (OLG-204), keyed by a server-derived reference_id (account+Idempotency-Key). Fixes the NORMAL/PITY draw state at reserve time and the drawn printingIds at finalize time so retries never re-roll or double-advance the pity counter.';
comment on column public.pack_order.status is
  'reserved: pity state fixed, draw not yet computed/charged. drawn: draw result and pity_counter_after are final; safe to replay BP debit + card issuance from drawn_printing_ids.';

alter table public.pack_order enable row level security;

revoke all on table public.pack_order from public, anon, authenticated, service_role;
grant select on table public.pack_order to service_role;

create index pack_order_account_idx on public.pack_order (account_id, created_at desc);

create or replace function public.reserve_pack_order(
  p_account_id uuid,
  p_idempotency_key text,
  p_reference_id text,
  p_pack_definition_id text,
  p_pack_definition_version integer,
  p_pity_threshold integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_counter public.pack_pity_counter%rowtype;
  v_existing public.pack_order%rowtype;
  v_state text;
begin
  if p_account_id is null
    or p_idempotency_key is null
    or p_idempotency_key !~ '^[A-Za-z0-9_-]{1,128}$'
    or p_reference_id is null
    or char_length(p_reference_id) not between 1 and 128
    or p_pack_definition_id is null
    or p_pack_definition_id !~ '^[A-Z][A-Z0-9_]{0,63}$'
    or p_pack_definition_version is null
    or p_pack_definition_version < 1
    or p_pity_threshold is null
    or p_pity_threshold < 1
  then
    raise exception using errcode = '22023', message = 'PACK_ORDER_INPUT_INVALID';
  end if;

  select * into v_existing from public.pack_order where reference_id = p_reference_id;
  if found then
    if v_existing.account_id <> p_account_id
      or v_existing.idempotency_key <> p_idempotency_key
      or v_existing.pack_definition_id <> p_pack_definition_id
      or v_existing.pack_definition_version <> p_pack_definition_version
    then
      raise exception using errcode = '22023', message = 'PACK_ORDER_CONFLICT';
    end if;
    if v_existing.status = 'drawn' then
      return jsonb_build_object(
        'state', 'replay',
        'reference_id', v_existing.reference_id,
        'pity_state', v_existing.pity_state,
        'pity_counter_before', v_existing.pity_counter_before,
        'drawn_printing_ids', to_jsonb(v_existing.drawn_printing_ids),
        'pity_counter_after', v_existing.pity_counter_after
      );
    end if;
    return jsonb_build_object(
      'state', 'active_replay',
      'reference_id', v_existing.reference_id,
      'pity_state', v_existing.pity_state,
      'pity_counter_before', v_existing.pity_counter_before
    );
  end if;

  insert into public.pack_pity_counter (account_id) values (p_account_id)
    on conflict (account_id) do nothing;
  select * into v_counter from public.pack_pity_counter where account_id = p_account_id;

  v_state := case when v_counter.counter >= p_pity_threshold - 1 then 'PITY' else 'NORMAL' end;

  begin
    insert into public.pack_order (
      reference_id, account_id, idempotency_key, pack_definition_id, pack_definition_version,
      pity_counter_before, pity_state, status
    ) values (
      p_reference_id, p_account_id, p_idempotency_key, p_pack_definition_id, p_pack_definition_version,
      v_counter.counter, v_state, 'reserved'
    );
  exception when unique_violation then
    -- 並行requestが先に同じreference_idの行を作った。その内容で同じ判定を返す(新しい行は作らない)。
    select * into v_existing from public.pack_order where reference_id = p_reference_id;
    if not found
      or v_existing.account_id <> p_account_id
      or v_existing.idempotency_key <> p_idempotency_key
    then
      raise exception using errcode = '22023', message = 'PACK_ORDER_CONFLICT';
    end if;
    if v_existing.status = 'drawn' then
      return jsonb_build_object(
        'state', 'replay',
        'reference_id', v_existing.reference_id,
        'pity_state', v_existing.pity_state,
        'pity_counter_before', v_existing.pity_counter_before,
        'drawn_printing_ids', to_jsonb(v_existing.drawn_printing_ids),
        'pity_counter_after', v_existing.pity_counter_after
      );
    end if;
    return jsonb_build_object(
      'state', 'active_replay',
      'reference_id', v_existing.reference_id,
      'pity_state', v_existing.pity_state,
      'pity_counter_before', v_existing.pity_counter_before
    );
  end;

  return jsonb_build_object(
    'state', 'reserved',
    'reference_id', p_reference_id,
    'pity_state', v_state,
    'pity_counter_before', v_counter.counter
  );
end;
$$;

revoke all on function public.reserve_pack_order(uuid, text, text, text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.reserve_pack_order(uuid, text, text, text, integer, integer)
  to service_role;

create or replace function public.finalize_pack_order(
  p_account_id uuid,
  p_reference_id text,
  p_drawn_printing_ids text[],
  p_pity_counter_after integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.pack_order%rowtype;
  v_updated integer;
begin
  if p_account_id is null
    or p_reference_id is null
    or char_length(p_reference_id) not between 1 and 128
    or p_drawn_printing_ids is null
    or array_length(p_drawn_printing_ids, 1) <> 5
    or p_pity_counter_after is null
    or p_pity_counter_after < 0
    or not (
      select bool_and(printing_id ~ '^[1-9][0-9]*-[A-Z][0-9]{3}-[A-Z]{1,3}$')
      from unnest(p_drawn_printing_ids) as printing_id
    )
  then
    raise exception using errcode = '22023', message = 'PACK_ORDER_INPUT_INVALID';
  end if;

  select * into v_order from public.pack_order where reference_id = p_reference_id for update;
  if not found or v_order.account_id <> p_account_id then
    raise exception using errcode = '22023', message = 'PACK_ORDER_NOT_FOUND';
  end if;

  if v_order.status = 'drawn' then
    return jsonb_build_object(
      'state', 'replay',
      'pity_state', v_order.pity_state,
      'drawn_printing_ids', to_jsonb(v_order.drawn_printing_ids),
      'pity_counter_after', v_order.pity_counter_after
    );
  end if;

  -- 天井counterのcompare-and-set: reserve時点(pity_counter_before)からまだ動いていない時だけ適用する。
  -- 他のorder(別idempotency_key)が先にcounterを進めていた場合は0行更新でstale扱いにする。
  update public.pack_pity_counter
     set counter = p_pity_counter_after, updated_at = statement_timestamp()
   where account_id = p_account_id and counter = v_order.pity_counter_before;
  get diagnostics v_updated = row_count;
  if v_updated = 0 then
    return jsonb_build_object('state', 'stale_pity_state');
  end if;

  update public.pack_order
     set status = 'drawn',
         drawn_printing_ids = p_drawn_printing_ids,
         pity_counter_after = p_pity_counter_after,
         finalized_at = statement_timestamp()
   where reference_id = p_reference_id;

  return jsonb_build_object(
    'state', 'finalized',
    'pity_state', v_order.pity_state,
    'drawn_printing_ids', to_jsonb(p_drawn_printing_ids),
    'pity_counter_after', p_pity_counter_after
  );
end;
$$;

revoke all on function public.finalize_pack_order(uuid, text, text[], integer)
  from public, anon, authenticated;
grant execute on function public.finalize_pack_order(uuid, text, text[], integer)
  to service_role;
