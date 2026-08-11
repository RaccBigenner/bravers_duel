-- OLG-202: 初回無償starterのonboarding_bound判定に使う「1アカウント1回」の請求記録。
-- 実際のcard_instance発行はOLG-200のissue_card_instanceを、starterの中身の枚数分だけ
-- server側(starterIssuance.ts)から繰り返し呼ぶ。ここでは「その一連の発行が初回無償の1回である」
-- ことをaccount単位で保証するclaim行だけを持つ。card_instance自体の内容一致検査は
-- issue_card_instance側の冪等性に任せ、ここで二重には持たない。

create table public.starter_claim (
  account_id uuid primary key references public.account (account_id),
  starter_id text not null,
  starter_version integer not null,
  reference_id text not null,
  created_at timestamptz not null default statement_timestamp(),
  constraint starter_claim_starter_id_format check (starter_id ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  constraint starter_claim_starter_version_positive check (starter_version >= 1),
  constraint starter_claim_reference_id_format check (
    char_length(reference_id) between 1 and 128
  )
);

comment on table public.starter_claim is
  'One row per account: which starter it claimed for free (OLG-202). The primary key on account_id enforces at most one free starter per account regardless of which starterId is chosen.';

alter table public.starter_claim enable row level security;

revoke all on table public.starter_claim from public, anon, authenticated, service_role;
grant select on table public.starter_claim to service_role;

-- 初回無償starterの請求権を1回だけ確定する。実際のcard_instance発行はこのRPCの外
-- (TS側のstarterIssuance.ts)で、同じreference_idを使ってissue_card_instanceを冪等に繰り返し呼ぶ。
-- 同一account×同一starter×同一reference_idの再送はreplayへ、既に別starterを請求済みの場合は
-- already_claimedへ倒し、どちらもfail closedで新しい行を作らない。
create or replace function public.claim_free_starter(
  p_account_id uuid,
  p_starter_id text,
  p_starter_version integer,
  p_reference_id text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing public.starter_claim%rowtype;
begin
  if p_account_id is null
    or p_starter_id is null
    or p_starter_id !~ '^[A-Z][A-Z0-9_]{0,63}$'
    or p_starter_version is null
    or p_starter_version < 1
    or p_reference_id is null
    or char_length(p_reference_id) not between 1 and 128
  then
    raise exception using errcode = '22023', message = 'STARTER_CLAIM_INPUT_INVALID';
  end if;

  begin
    insert into public.starter_claim (account_id, starter_id, starter_version, reference_id)
    values (p_account_id, p_starter_id, p_starter_version, p_reference_id);
  exception when unique_violation then
    -- 既にこのaccountはclaim済み。同一起票内容ならreplay、別starterならalready_claimedを返し、
    -- どちらも既存行は書き換えない(starter_claimは追記もしない1行専有の請求記録のため)。
    select * into v_existing from public.starter_claim where account_id = p_account_id;
    if v_existing.starter_id = p_starter_id
      and v_existing.starter_version = p_starter_version
      and v_existing.reference_id = p_reference_id
    then
      return jsonb_build_object(
        'state', 'replay',
        'starter_id', v_existing.starter_id,
        'starter_version', v_existing.starter_version,
        'reference_id', v_existing.reference_id
      );
    end if;
    return jsonb_build_object(
      'state', 'already_claimed',
      'starter_id', v_existing.starter_id,
      'starter_version', v_existing.starter_version,
      'reference_id', v_existing.reference_id
    );
  end;

  return jsonb_build_object(
    'state', 'claimed',
    'starter_id', p_starter_id,
    'starter_version', p_starter_version,
    'reference_id', p_reference_id
  );
end;
$$;

revoke all on function public.claim_free_starter(uuid, text, integer, text)
  from public, anon, authenticated;
grant execute on function public.claim_free_starter(uuid, text, integer, text)
  to service_role;
