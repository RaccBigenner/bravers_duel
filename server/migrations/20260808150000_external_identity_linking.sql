-- OLG-112: 匿名accountへLINE/Googleの外部IDをlinkする。
-- 設計8.3: 内部IDはaccount_id、外部IDは(issuer, subject)で一意。メール一致での自動マージはしない。
-- 設計8.4: Authorization Code + PKCE、state/nonce/issuer/audience/署名/期限はTS純粋層
-- （server/src/auth/externalIdentityLinking.ts、commit 220e32c）が検証する。ここはその前後の
-- 原子性（CSRF token突合・一意性・冪等finalize・クールダウン記録）だけを担う。
--
-- スコープ外（別taskで実装）: controller配線（/auth/link/{provider}/start・callback）、
-- 実OAuth client登録、unlink（＝最後の回復可能な認証手段を削除不可にする制約は
-- unlink実装時に追加する。このmigrationはlink専用でunlink経路を持たない）。

create table public.external_identity (
  identity_id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.account (account_id) on delete cascade,
  provider text not null,
  issuer text not null,
  subject text not null,
  email text,
  email_verified boolean not null default false,
  linked_at timestamptz not null default statement_timestamp(),
  constraint external_identity_provider_allowlist check (provider in ('google', 'line')),
  constraint external_identity_issuer_length check (
    char_length(issuer) between 1 and 255
  ),
  constraint external_identity_subject_length check (
    char_length(subject) between 1 and 255
  ),
  constraint external_identity_email_length check (
    email is null or char_length(email) between 1 and 320
  ),
  constraint external_identity_email_verified_requires_email check (
    email_verified = false or email is not null
  )
);

comment on table public.external_identity is
  'Design 8.3: external identity uniqueness is (issuer, subject), never email. No auto-merge on matching email.';
comment on column public.external_identity.subject is
  'OIDC sub claim as returned by the provider. Opaque, not attacker-controlled input at insert time (verified upstream).';

-- (issuer, subject)は設計8.3の一意条件そのもの。同じ外部IDを別accountへ二重にlinkできない。
alter table public.external_identity
  add constraint external_identity_issuer_subject_unique unique (issuer, subject);

-- 1account 1provider 1件。同じproviderで別の外部IDへ差し替えたい場合はunlink実装後に対応する。
alter table public.external_identity
  add constraint external_identity_account_provider_unique unique (account_id, provider);

alter table public.external_identity enable row level security;

-- account rootと同じ扱い：Data APIからの直接read/writeを与えない。書込みはSECURITY DEFINER RPC限定。
revoke all on table public.external_identity from public, anon, authenticated, service_role;
grant select on table public.external_identity to service_role;

create index external_identity_account_idx on public.external_identity (account_id);

-- 設計8.4:「新規認証リンク直後の高価値交換にクールダウン」。link成功時にfinalize RPCがここへ書く。
alter table public.account
  add column if not exists identity_link_cooldown_until timestamptz;

comment on column public.account.identity_link_cooldown_until is
  'Design 8.4 post-link cooldown for high-value operations (trade etc.). Set by finalize_identity_link, read-only elsewhere.';

-- OAuth state/PKCE往復のための短命台帳。guest_bootstrap_attemptと同じ二段階claim構造。
create table public.identity_link_attempt (
  attempt_id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.account (account_id) on delete cascade,
  provider text not null,
  state_digest bytea not null unique,
  digest_format_version smallint not null default 1,
  digest_key_version smallint not null,
  nonce text not null,
  code_verifier text not null,
  attempt_state text not null default 'PENDING',
  claim_generation bigint not null default 0,
  linked_identity_id uuid references public.external_identity (identity_id),
  created_at timestamptz not null default statement_timestamp(),
  updated_at timestamptz not null default statement_timestamp(),
  expires_at timestamptz not null default (statement_timestamp() + interval '10 minutes'),
  constraint identity_link_attempt_provider_allowlist check (provider in ('google', 'line')),
  constraint identity_link_attempt_state_digest_length check (octet_length(state_digest) = 32),
  constraint identity_link_attempt_key_versions check (
    digest_format_version = 1
    and digest_key_version between 1 and 32767
    and claim_generation >= 0
  ),
  -- generatePkceCodeVerifier/generateLinkAttemptToken（32バイトCSPRNGのbase64url）と同じ形。
  constraint identity_link_attempt_nonce_format check (nonce ~ '^[A-Za-z0-9_-]{43}$'),
  constraint identity_link_attempt_code_verifier_format check (
    code_verifier ~ '^[A-Za-z0-9_-]{43}$'
  ),
  constraint identity_link_attempt_state check (
    attempt_state in ('PENDING', 'CALLBACK_RECEIVED', 'LINKED')
  ),
  constraint identity_link_attempt_state_shape check (
    (attempt_state in ('PENDING', 'CALLBACK_RECEIVED') and linked_identity_id is null)
    or (attempt_state = 'LINKED' and linked_identity_id is not null)
  ),
  constraint identity_link_attempt_expiry_order check (expires_at > created_at)
);

comment on table public.identity_link_attempt is
  'Short-lived (10 min) CSRF/PKCE ledger for one Authorization Code + PKCE round trip. Not a credential store.';
comment on column public.identity_link_attempt.state_digest is
  'HMAC-SHA-256 digest of the OAuth state parameter. The raw state value is never stored, only matched by digest.';
comment on column public.identity_link_attempt.nonce is
  'Raw OIDC nonce. Not attacker-controlled and never exposed to the browser; must be recoverable to verify the id_token nonce claim.';
comment on column public.identity_link_attempt.code_verifier is
  'Raw PKCE code_verifier. Server-only, used once in the token exchange request; not a long-lived credential.';

alter table public.identity_link_attempt enable row level security;

revoke all on table public.identity_link_attempt
  from public, anon, authenticated, service_role;

create index identity_link_attempt_expires_idx
  on public.identity_link_attempt (expires_at);
create index identity_link_attempt_account_provider_idx
  on public.identity_link_attempt (account_id, provider, attempt_state);

-- RPC 1/3: 連携開始。既存の生きているattemptを使い捨てて置き換え、既にlink済みなら早期拒否する。
create or replace function public.begin_identity_link_attempt(
  p_account_id uuid,
  p_provider text,
  p_state_digest_hex text,
  p_digest_key_version smallint,
  p_nonce text,
  p_code_verifier text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_attempt_id uuid;
begin
  if p_account_id is null
    or p_provider is null or p_provider not in ('google', 'line')
    or p_state_digest_hex is null or p_state_digest_hex !~ '^[0-9a-f]{64}$'
    or p_digest_key_version is null or p_digest_key_version not between 1 and 32767
    or p_nonce is null or p_nonce !~ '^[A-Za-z0-9_-]{43}$'
    or p_code_verifier is null or p_code_verifier !~ '^[A-Za-z0-9_-]{43}$'
  then
    raise exception using errcode = '22023', message = 'INVALID_LINK_ATTEMPT_INPUT';
  end if;

  if not exists (select 1 from public.account where account_id = p_account_id) then
    raise exception using errcode = '22023', message = 'INVALID_LINK_ATTEMPT_INPUT';
  end if;

  if exists (
    select 1 from public.external_identity
    where account_id = p_account_id and provider = p_provider
  ) then
    raise exception using errcode = '22023', message = 'PROVIDER_ALREADY_LINKED';
  end if;

  -- 同じaccount/providerの前回未完了attemptを使い捨てる。他accountのattemptには触れない。
  delete from public.identity_link_attempt
  where account_id = p_account_id
    and provider = p_provider
    and attempt_state <> 'LINKED';

  -- 他account分の期限切れ残骸を少量ずつ掃除する。LINKEDは外部identityが正本なので触らない。
  with expired as (
    select attempt_id
    from public.identity_link_attempt
    where expires_at <= statement_timestamp()
      and attempt_state <> 'LINKED'
    order by expires_at
    for update skip locked
    limit 32
  )
  delete from public.identity_link_attempt as attempt
  using expired
  where attempt.attempt_id = expired.attempt_id;

  insert into public.identity_link_attempt (
    account_id, provider, state_digest, digest_key_version, nonce, code_verifier
  )
  values (
    p_account_id, p_provider, decode(p_state_digest_hex, 'hex'), p_digest_key_version,
    p_nonce, p_code_verifier
  )
  returning attempt_id into v_attempt_id;

  return jsonb_build_object('state', 'created', 'attempt_id', v_attempt_id);
end;
$$;

revoke all on function public.begin_identity_link_attempt(uuid, text, text, smallint, text, text)
  from public, anon, authenticated, service_role;

-- RPC 2/3: callbackが受け取ったstateをdigestで突合し、一度だけ消費してnonce/code_verifierを返す。
-- 二重callback・stale再送はPENDINGでなくなった時点で拒否する（単一使用）。
create or replace function public.claim_identity_link_attempt(
  p_state_digest_hex text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_attempt public.identity_link_attempt%rowtype;
begin
  if p_state_digest_hex is null or p_state_digest_hex !~ '^[0-9a-f]{64}$' then
    raise exception using errcode = '22023', message = 'LINK_ATTEMPT_NOT_FOUND';
  end if;

  select * into v_attempt
  from public.identity_link_attempt
  where state_digest = decode(p_state_digest_hex, 'hex')
  for update;

  if not found
    or v_attempt.attempt_state <> 'PENDING'
    or v_attempt.expires_at <= statement_timestamp()
  then
    raise exception using errcode = '22023', message = 'LINK_ATTEMPT_NOT_FOUND';
  end if;

  update public.identity_link_attempt
     set attempt_state = 'CALLBACK_RECEIVED',
         claim_generation = claim_generation + 1,
         updated_at = statement_timestamp()
   where attempt_id = v_attempt.attempt_id;

  return jsonb_build_object(
    'attempt_id', v_attempt.attempt_id,
    'account_id', v_attempt.account_id,
    'provider', v_attempt.provider,
    'nonce', v_attempt.nonce,
    'code_verifier', v_attempt.code_verifier
  );
end;
$$;

revoke all on function public.claim_identity_link_attempt(text)
  from public, anon, authenticated, service_role;

-- RPC 3/3: id_token検証（TS純粋層）が終わった後だけ呼ぶ。(issuer, subject)一意性・
-- 冪等replay・クールダウン記録・account.is_anonymous解除を同じtransactionで確定する。
create or replace function public.finalize_identity_link(
  p_attempt_id uuid,
  p_issuer text,
  p_subject text,
  p_email text,
  p_email_verified boolean,
  p_cooldown_interval interval default interval '24 hours'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_attempt public.identity_link_attempt%rowtype;
  v_existing public.external_identity%rowtype;
  v_identity_id uuid;
  v_cooldown_until timestamptz;
begin
  if p_attempt_id is null
    or p_issuer is null or char_length(p_issuer) not between 1 and 255
    or p_subject is null or char_length(p_subject) not between 1 and 255
    or (p_email is not null and char_length(p_email) not between 1 and 320)
  then
    raise exception using errcode = '22023', message = 'INVALID_LINK_ATTEMPT_INPUT';
  end if;

  select * into v_attempt
  from public.identity_link_attempt
  where attempt_id = p_attempt_id
  for update;

  if not found
    or v_attempt.attempt_state <> 'CALLBACK_RECEIVED'
    or v_attempt.expires_at <= statement_timestamp()
  then
    raise exception using errcode = '22023', message = 'LINK_ATTEMPT_NOT_FOUND';
  end if;

  -- 設計8.3: メール一致で自動マージしない。(issuer, subject)一致だけを同一IDとみなす。
  select * into v_existing
  from public.external_identity
  where issuer = p_issuer and subject = p_subject
  for update;

  if found and v_existing.account_id <> v_attempt.account_id then
    raise exception using errcode = '22023', message = 'IDENTITY_ALREADY_LINKED_ELSEWHERE';
  end if;

  if found and v_existing.account_id = v_attempt.account_id then
    -- 同一token exchangeの再送（Worker再起動等での応答喪失）に対する冪等replay。
    v_identity_id := v_existing.identity_id;
  else
    insert into public.external_identity (
      account_id, provider, issuer, subject, email, email_verified
    )
    values (
      v_attempt.account_id, v_attempt.provider, p_issuer, p_subject, p_email,
      coalesce(p_email_verified, false)
    )
    returning identity_id into v_identity_id;
  end if;

  v_cooldown_until := statement_timestamp() + p_cooldown_interval;

  update public.account
     set is_anonymous = false,
         retention_protected = true,
         identity_link_cooldown_until = v_cooldown_until,
         last_active_at = statement_timestamp()
   where account_id = v_attempt.account_id;

  update public.identity_link_attempt
     set attempt_state = 'LINKED',
         linked_identity_id = v_identity_id,
         updated_at = statement_timestamp()
   where attempt_id = v_attempt.attempt_id;

  return jsonb_build_object(
    'identity_id', v_identity_id,
    'account_id', v_attempt.account_id,
    'provider', v_attempt.provider,
    'cooldown_until', v_cooldown_until
  );
end;
$$;

revoke all on function public.finalize_identity_link(uuid, text, text, text, boolean, interval)
  from public, anon, authenticated, service_role;
