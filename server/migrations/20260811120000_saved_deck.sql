-- OLG-207: 所持カードから組んだデッキの保存/一覧/更新/削除。
--
-- card_instance/bp_*(OLG-200)とは違い、保存デッキ自体は改名・組み替え・削除ができる
-- 利用者の可変リソースなので、追記型イベントではなく1行更新+楽観lock(version)で持つ。
-- 40枚・キャラ3枠ちょうど等の合法性判定はDBに持ち込まず、engine/src/deckLegality.tsの
-- checkDeckForSaveをTS側(server/src/ledger/deckManagement.ts)が呼んでから
-- ここのRPCへ渡す(docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 5.4)。
--
-- deck_idはissue_card_instanceのinstance_idと同じ考え方で、呼出側(server)が
-- 事前に決定的に導出する(server/src/ledger/deterministicDeckId.ts)。同じIdempotency-Keyの
-- 再送は同じdeck_idに収束し、内容が完全一致すればreplayとして扱う。

create table public.saved_deck (
  deck_id uuid primary key,
  account_id uuid not null references public.account (account_id),
  name text not null,
  character_printing_ids text[] not null,
  card_printing_ids text[] not null,
  format_id text not null,
  format_version integer not null,
  created_reference_id text not null,
  created_at timestamptz not null default statement_timestamp(),
  updated_at timestamptz not null default statement_timestamp(),
  version bigint not null default 1,
  constraint saved_deck_name_length check (char_length(name) between 1 and 40),
  constraint saved_deck_character_count check (
    array_length(character_printing_ids, 1) between 2 and 3
  ),
  constraint saved_deck_card_count check (
    array_length(card_printing_ids, 1) between 1 and 60
  ),
  constraint saved_deck_format_id_format check (format_id ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  constraint saved_deck_format_version_positive check (format_version >= 1),
  constraint saved_deck_created_reference_id_format check (
    char_length(created_reference_id) between 1 and 128
  ),
  constraint saved_deck_version_positive check (version >= 1)
);

comment on table public.saved_deck is
  'One row per saved deck draft (OLG-207). Mutable by design (rename/rebuild/delete), unlike the append-only card_instance/bp_ledger tables. character_printing_ids/card_printing_ids are printingId lists, duplicates allowed on card_printing_ids for multi-copy cards.';
comment on column public.saved_deck.created_reference_id is
  'Idempotency-Key-derived reference recorded at creation, used only to disambiguate deck_id collisions across accounts during replay checks.';

create index saved_deck_account_idx
  on public.saved_deck (account_id, updated_at desc);

alter table public.saved_deck enable row level security;

revoke all on table public.saved_deck from public, anon, authenticated, service_role;
grant select on table public.saved_deck to service_role;

-- printingIdの配列を1件ずつ検査する(CHECK制約はsubqueryを取れないため関数側で行う)。
create or replace function public.saved_deck_printing_ids_valid(p_printing_ids text[])
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_pid text;
begin
  if p_printing_ids is null then
    return false;
  end if;
  foreach v_pid in array p_printing_ids loop
    if v_pid !~ '^[1-9][0-9]*-[A-Z][0-9]{3}-[A-Z]{1,3}$' then
      return false;
    end if;
  end loop;
  return true;
end;
$$;

revoke all on function public.saved_deck_printing_ids_valid(text[])
  from public, anon, authenticated;
grant execute on function public.saved_deck_printing_ids_valid(text[]) to service_role;

-- そのaccountが所持している(AVAILABLE状態でACCOUNTが持つ)個体をprintingId単位で集計する。
-- デッキ編成画面は「今すぐ使える所持カード」だけを候補にするため、TRADE_ESCROW/MATCH_LOCKED/
-- FROZEN/REVOKEDは数えない(それらは別の処理が既に専有中、または利用不可)。
create or replace function public.list_owned_cards(p_account_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_account_id is null then
    raise exception using errcode = '22023', message = 'SAVED_DECK_INPUT_INVALID';
  end if;

  return coalesce(
    (
      select jsonb_agg(
        jsonb_build_object('printing_id', printing_id, 'count', owned_count)
        order by printing_id
      )
      from (
        select printing_id, count(*)::int as owned_count
        from public.card_instance
        where current_owner_type = 'ACCOUNT'
          and current_owner_account_id = p_account_id
          and state = 'AVAILABLE'
        group by printing_id
      ) grouped
    ),
    '[]'::jsonb
  );
end;
$$;

revoke all on function public.list_owned_cards(uuid) from public, anon, authenticated;
grant execute on function public.list_owned_cards(uuid) to service_role;

-- そのaccountが保存しているデッキを一覧する(更新が新しい順)。
create or replace function public.list_saved_decks(p_account_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_account_id is null then
    raise exception using errcode = '22023', message = 'SAVED_DECK_INPUT_INVALID';
  end if;

  return coalesce(
    (
      select jsonb_agg(
        jsonb_build_object(
          'deck_id', deck_id,
          'name', name,
          'character_printing_ids', to_jsonb(character_printing_ids),
          'card_printing_ids', to_jsonb(card_printing_ids),
          'format_id', format_id,
          'format_version', format_version,
          'version', version,
          'updated_at', to_char(updated_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS."000Z"')
        )
        order by updated_at desc
      )
      from public.saved_deck
      where account_id = p_account_id
    ),
    '[]'::jsonb
  );
end;
$$;

revoke all on function public.list_saved_decks(uuid) from public, anon, authenticated;
grant execute on function public.list_saved_decks(uuid) to service_role;

-- 新規デッキを1件作る。p_deck_idはserver側がIdempotency-Keyから決定的に導いた値
-- (issue_card_instanceと同じ考え方)。同じdeck_idの再送は、内容が完全一致すれば
-- 'replay'を返し、不一致なら'conflict'にしてfail closedにする(内容を書き換えない)。
create or replace function public.create_saved_deck(
  p_deck_id uuid,
  p_account_id uuid,
  p_name text,
  p_character_printing_ids text[],
  p_card_printing_ids text[],
  p_format_id text,
  p_format_version integer,
  p_reference_id text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing public.saved_deck%rowtype;
begin
  if p_deck_id is null
    or p_account_id is null
    or p_name is null
    or char_length(p_name) not between 1 and 40
    or p_character_printing_ids is null
    or array_length(p_character_printing_ids, 1) is null
    or array_length(p_character_printing_ids, 1) not between 2 and 3
    or not public.saved_deck_printing_ids_valid(p_character_printing_ids)
    or p_card_printing_ids is null
    or array_length(p_card_printing_ids, 1) is null
    or array_length(p_card_printing_ids, 1) not between 1 and 60
    or not public.saved_deck_printing_ids_valid(p_card_printing_ids)
    or p_format_id is null
    or p_format_id !~ '^[A-Z][A-Z0-9_]{0,63}$'
    or p_format_version is null
    or p_format_version < 1
    or p_reference_id is null
    or char_length(p_reference_id) not between 1 and 128
  then
    raise exception using errcode = '22023', message = 'SAVED_DECK_INPUT_INVALID';
  end if;

  begin
    insert into public.saved_deck (
      deck_id, account_id, name, character_printing_ids, card_printing_ids,
      format_id, format_version, created_reference_id
    ) values (
      p_deck_id, p_account_id, p_name, p_character_printing_ids, p_card_printing_ids,
      p_format_id, p_format_version, p_reference_id
    );
  exception when unique_violation then
    select * into v_existing from public.saved_deck where deck_id = p_deck_id;
    if found
      and v_existing.account_id = p_account_id
      and v_existing.name = p_name
      and v_existing.character_printing_ids = p_character_printing_ids
      and v_existing.card_printing_ids = p_card_printing_ids
      and v_existing.format_id = p_format_id
      and v_existing.format_version = p_format_version
    then
      return jsonb_build_object(
        'state', 'replay',
        'deck_id', v_existing.deck_id,
        'version', v_existing.version,
        'updated_at',
          to_char(v_existing.updated_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS."000Z"')
      );
    end if;
    raise exception using errcode = '22023', message = 'SAVED_DECK_CREATE_CONFLICT';
  end;

  select * into v_existing from public.saved_deck where deck_id = p_deck_id;
  return jsonb_build_object(
    'state', 'created',
    'deck_id', v_existing.deck_id,
    'version', v_existing.version,
    'updated_at',
      to_char(v_existing.updated_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS."000Z"')
  );
end;
$$;

revoke all on function public.create_saved_deck(
  uuid, uuid, text, text[], text[], text, integer, text
) from public, anon, authenticated;
grant execute on function public.create_saved_deck(
  uuid, uuid, text, text[], text[], text, integer, text
) to service_role;

-- 既存デッキを1件だけ更新する(改名・組み替え)。account_id不一致は他人のデッキへの
-- 書き込みなので'not_found'として存在を漏らさない。p_expected_versionと現在値が
-- 一致した時だけ書き換える(compare-and-set)。新しい内容が現在値と既に一致するなら
-- versionのずれに関わらず'replay'として扱い、そのまま同じ結果へ収束させる(二重送信対策)。
create or replace function public.update_saved_deck(
  p_deck_id uuid,
  p_account_id uuid,
  p_expected_version bigint,
  p_name text,
  p_character_printing_ids text[],
  p_card_printing_ids text[],
  p_format_id text,
  p_format_version integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing public.saved_deck%rowtype;
begin
  if p_deck_id is null
    or p_account_id is null
    or p_expected_version is null
    or p_expected_version < 1
    or p_name is null
    or char_length(p_name) not between 1 and 40
    or p_character_printing_ids is null
    or array_length(p_character_printing_ids, 1) is null
    or array_length(p_character_printing_ids, 1) not between 2 and 3
    or not public.saved_deck_printing_ids_valid(p_character_printing_ids)
    or p_card_printing_ids is null
    or array_length(p_card_printing_ids, 1) is null
    or array_length(p_card_printing_ids, 1) not between 1 and 60
    or not public.saved_deck_printing_ids_valid(p_card_printing_ids)
    or p_format_id is null
    or p_format_id !~ '^[A-Z][A-Z0-9_]{0,63}$'
    or p_format_version is null
    or p_format_version < 1
  then
    raise exception using errcode = '22023', message = 'SAVED_DECK_INPUT_INVALID';
  end if;

  select * into v_existing
    from public.saved_deck
   where deck_id = p_deck_id and account_id = p_account_id
   for update;
  if not found then
    return jsonb_build_object('state', 'not_found');
  end if;

  if v_existing.name = p_name
    and v_existing.character_printing_ids = p_character_printing_ids
    and v_existing.card_printing_ids = p_card_printing_ids
    and v_existing.format_id = p_format_id
    and v_existing.format_version = p_format_version
  then
    return jsonb_build_object(
      'state', 'replay',
      'deck_id', v_existing.deck_id,
      'version', v_existing.version,
      'updated_at',
        to_char(v_existing.updated_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS."000Z"')
    );
  end if;

  if v_existing.version <> p_expected_version then
    return jsonb_build_object('state', 'version_mismatch', 'version', v_existing.version);
  end if;

  update public.saved_deck
     set name = p_name,
         character_printing_ids = p_character_printing_ids,
         card_printing_ids = p_card_printing_ids,
         format_id = p_format_id,
         format_version = p_format_version,
         version = version + 1,
         updated_at = statement_timestamp()
   where deck_id = p_deck_id
  returning * into v_existing;

  return jsonb_build_object(
    'state', 'updated',
    'deck_id', v_existing.deck_id,
    'version', v_existing.version,
    'updated_at',
      to_char(v_existing.updated_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS."000Z"')
  );
end;
$$;

revoke all on function public.update_saved_deck(
  uuid, uuid, bigint, text, text[], text[], text, integer
) from public, anon, authenticated;
grant execute on function public.update_saved_deck(
  uuid, uuid, bigint, text, text[], text[], text, integer
) to service_role;

-- 既存デッキを1件削除する。既に存在しない(=前回の削除が成功済み)場合もreplayとして
-- 成功扱いにする(削除の再送は安全)。account_id不一致・version不一致はupdateと同じ扱い。
create or replace function public.delete_saved_deck(
  p_deck_id uuid,
  p_account_id uuid,
  p_expected_version bigint
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing public.saved_deck%rowtype;
begin
  if p_deck_id is null or p_account_id is null or p_expected_version is null or p_expected_version < 1
  then
    raise exception using errcode = '22023', message = 'SAVED_DECK_INPUT_INVALID';
  end if;

  select * into v_existing
    from public.saved_deck
   where deck_id = p_deck_id and account_id = p_account_id
   for update;
  if not found then
    return jsonb_build_object('state', 'replay');
  end if;

  if v_existing.version <> p_expected_version then
    return jsonb_build_object('state', 'version_mismatch', 'version', v_existing.version);
  end if;

  delete from public.saved_deck where deck_id = p_deck_id;
  return jsonb_build_object('state', 'deleted');
end;
$$;

revoke all on function public.delete_saved_deck(uuid, uuid, bigint)
  from public, anon, authenticated;
grant execute on function public.delete_saved_deck(uuid, uuid, bigint) to service_role;
