-- OLG-404: 対戦結果からのレート計算（Glicko-2）と履歴。
-- Glicko-2の数値計算自体（volatilityの反復解など）はDBでは行わず、server側の純粋関数
-- （server/src/rating/glicko2.ts）が計算した「更新後の値」をこのRPCで検証・確定させるだけにする。
-- 楽観的並行制御（expected値がcurrent値と一致した時だけ確定）はOLG-200のtransfer_card_instanceと
-- 同じCAS方式。両者のrating行を同一transactionで更新し、rating_historyへ2行（各account視点で1行）
-- 追記する。既に同じ(match_id, account_id)が記録済みならreplayとして冪等に扱う。
--
-- 仕様: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 4.2「レートマッチ」
-- - 初期値: rating 1500 / RD 350 / volatility 0.06
-- - 引き分けは0.5、TIMEOUT敗北も通常の敗北と同じに反映する（scoreの決め方は呼び出し側の責務）

create table public.rating (
  account_id uuid not null references public.account (account_id),
  format_id text not null,
  rating double precision not null default 1500,
  rating_deviation double precision not null default 350,
  volatility double precision not null default 0.06,
  games_played bigint not null default 0,
  updated_at timestamptz not null default statement_timestamp(),
  primary key (account_id, format_id),
  constraint rating_format_id_format check (format_id ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  constraint rating_rating_deviation_positive check (rating_deviation > 0),
  constraint rating_volatility_positive check (volatility > 0),
  constraint rating_games_played_non_negative check (games_played >= 0)
);

comment on table public.rating is
  'Current Glicko-2 state per account+format. Projection kept in sync with rating_history inside the same transaction as record_match_rating_result.';

create table public.rating_history (
  history_id bigint generated always as identity primary key,
  match_id text not null,
  format_id text not null,
  account_id uuid not null references public.account (account_id),
  opponent_account_id uuid not null references public.account (account_id),
  score numeric not null,
  rating_before double precision not null,
  rating_deviation_before double precision not null,
  volatility_before double precision not null,
  rating_after double precision not null,
  rating_deviation_after double precision not null,
  volatility_after double precision not null,
  games_played_after bigint not null,
  created_at timestamptz not null default statement_timestamp(),
  constraint rating_history_match_id_format check (match_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  constraint rating_history_format_id_format check (format_id ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  constraint rating_history_score_valid check (score in (0, 0.5, 1)),
  constraint rating_history_no_self_match check (account_id <> opponent_account_id),
  constraint rating_history_rating_deviation_before_positive check (rating_deviation_before > 0),
  constraint rating_history_volatility_before_positive check (volatility_before > 0),
  constraint rating_history_rating_deviation_after_positive check (rating_deviation_after > 0),
  constraint rating_history_volatility_after_positive check (volatility_after > 0),
  constraint rating_history_games_played_after_positive check (games_played_after >= 1),
  -- 同じ試合・同じaccountの結果は1回しか残らない（match_id再送はreplayへ収束させる）。
  constraint rating_history_idempotent_match unique (match_id, account_id)
);

comment on table public.rating_history is
  'Append-only per-match Glicko-2 result, one row per account per match. Never update or delete a row.';

create index rating_history_account_idx
  on public.rating_history (account_id, created_at);

alter table public.rating enable row level security;
alter table public.rating_history enable row level security;

revoke all on table public.rating from public, anon, authenticated, service_role;
revoke all on table public.rating_history from public, anon, authenticated, service_role;

grant select on table public.rating to service_role;
grant select on table public.rating_history to service_role;

-- 対戦結果1件ぶんのGlicko-2更新をCASで確定する。
-- p_expected_*はserverが直前に読んだ現在値、p_*_after_*はserver（glicko2.ts）が計算した更新後の値。
-- current値がexpectedと一致しない場合はcurrent値を添えてstate_mismatchを返し、呼出側が
-- 現在値で再計算してから再試行する（黙って別の値へ丸めない）。
create or replace function public.record_match_rating_result(
  p_match_id text,
  p_format_id text,
  p_account_id_a uuid,
  p_expected_rating_a double precision,
  p_expected_rating_deviation_a double precision,
  p_expected_volatility_a double precision,
  p_expected_games_played_a bigint,
  p_score_a numeric,
  p_rating_after_a double precision,
  p_rating_deviation_after_a double precision,
  p_volatility_after_a double precision,
  p_account_id_b uuid,
  p_expected_rating_b double precision,
  p_expected_rating_deviation_b double precision,
  p_expected_volatility_b double precision,
  p_expected_games_played_b bigint,
  p_score_b numeric,
  p_rating_after_b double precision,
  p_rating_deviation_after_b double precision,
  p_volatility_after_b double precision
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing_a public.rating_history%rowtype;
  v_existing_b public.rating_history%rowtype;
  v_found_a boolean;
  v_found_b boolean;
  v_current_a public.rating%rowtype;
  v_current_b public.rating%rowtype;
  v_games_after_a bigint;
  v_games_after_b bigint;
begin
  if p_match_id is null or p_match_id !~ '^[A-Za-z0-9_-]{1,128}$'
    or p_format_id is null or p_format_id !~ '^[A-Z][A-Z0-9_]{0,63}$'
    or p_account_id_a is null or p_account_id_b is null or p_account_id_a = p_account_id_b
    or p_score_a is null or p_score_a not in (0, 0.5, 1)
    or p_score_b is null or p_score_b not in (0, 0.5, 1)
    or p_score_a + p_score_b <> 1
    or p_expected_games_played_a is null or p_expected_games_played_a < 0
    or p_expected_games_played_b is null or p_expected_games_played_b < 0
    or p_expected_rating_deviation_a is null or p_expected_rating_deviation_a <= 0
    or p_expected_rating_deviation_b is null or p_expected_rating_deviation_b <= 0
    or p_expected_volatility_a is null or p_expected_volatility_a <= 0
    or p_expected_volatility_b is null or p_expected_volatility_b <= 0
    or p_rating_deviation_after_a is null or p_rating_deviation_after_a <= 0
    or p_rating_deviation_after_b is null or p_rating_deviation_after_b <= 0
    or p_volatility_after_a is null or p_volatility_after_a <= 0
    or p_volatility_after_b is null or p_volatility_after_b <= 0
  then
    raise exception using errcode = '22023', message = 'RATING_RESULT_INPUT_INVALID';
  end if;

  select * into v_existing_a from public.rating_history
    where match_id = p_match_id and account_id = p_account_id_a;
  v_found_a := found;
  select * into v_existing_b from public.rating_history
    where match_id = p_match_id and account_id = p_account_id_b;
  v_found_b := found;

  if v_found_a or v_found_b then
    -- 両側は必ず同一transactionで一緒に書くため、片方だけ存在する状態は破損（バグ）として fail closed する。
    if not (v_found_a and v_found_b) then
      raise exception using errcode = '22023', message = 'RATING_RESULT_PARTIAL_HISTORY';
    end if;
    if v_existing_a.opponent_account_id <> p_account_id_b
      or v_existing_a.score <> p_score_a
      or v_existing_a.rating_after <> p_rating_after_a
      or v_existing_a.rating_deviation_after <> p_rating_deviation_after_a
      or v_existing_a.volatility_after <> p_volatility_after_a
      or v_existing_b.opponent_account_id <> p_account_id_a
      or v_existing_b.score <> p_score_b
      or v_existing_b.rating_after <> p_rating_after_b
      or v_existing_b.rating_deviation_after <> p_rating_deviation_after_b
      or v_existing_b.volatility_after <> p_volatility_after_b
    then
      raise exception using errcode = '22023', message = 'RATING_RESULT_REPLAY_MISMATCH';
    end if;
    return jsonb_build_object(
      'state', 'replay',
      'rating_a', jsonb_build_object(
        'rating', v_existing_a.rating_after,
        'rating_deviation', v_existing_a.rating_deviation_after,
        'volatility', v_existing_a.volatility_after,
        'games_played', v_existing_a.games_played_after
      ),
      'rating_b', jsonb_build_object(
        'rating', v_existing_b.rating_after,
        'rating_deviation', v_existing_b.rating_deviation_after,
        'volatility', v_existing_b.volatility_after,
        'games_played', v_existing_b.games_played_after
      )
    );
  end if;

  -- 初対戦のaccountにも既定値の行を用意する（bp_walletのようなaccount作成時triggerにはしない。
  -- format_idごとに行が要り、account作成時点ではまだ対象formatが決まらないため）。
  insert into public.rating (account_id, format_id) values (p_account_id_a, p_format_id)
    on conflict (account_id, format_id) do nothing;
  insert into public.rating (account_id, format_id) values (p_account_id_b, p_format_id)
    on conflict (account_id, format_id) do nothing;

  -- 同じaccountを含む複数matchの同時確定でdeadlockしないよう、常にaccount_idの昇順でlockする。
  if p_account_id_a < p_account_id_b then
    select * into v_current_a from public.rating
      where account_id = p_account_id_a and format_id = p_format_id for update;
    select * into v_current_b from public.rating
      where account_id = p_account_id_b and format_id = p_format_id for update;
  else
    select * into v_current_b from public.rating
      where account_id = p_account_id_b and format_id = p_format_id for update;
    select * into v_current_a from public.rating
      where account_id = p_account_id_a and format_id = p_format_id for update;
  end if;

  if v_current_a.rating <> p_expected_rating_a
    or v_current_a.rating_deviation <> p_expected_rating_deviation_a
    or v_current_a.volatility <> p_expected_volatility_a
    or v_current_a.games_played <> p_expected_games_played_a
    or v_current_b.rating <> p_expected_rating_b
    or v_current_b.rating_deviation <> p_expected_rating_deviation_b
    or v_current_b.volatility <> p_expected_volatility_b
    or v_current_b.games_played <> p_expected_games_played_b
  then
    return jsonb_build_object(
      'state', 'state_mismatch',
      'rating_a', jsonb_build_object(
        'rating', v_current_a.rating,
        'rating_deviation', v_current_a.rating_deviation,
        'volatility', v_current_a.volatility,
        'games_played', v_current_a.games_played
      ),
      'rating_b', jsonb_build_object(
        'rating', v_current_b.rating,
        'rating_deviation', v_current_b.rating_deviation,
        'volatility', v_current_b.volatility,
        'games_played', v_current_b.games_played
      )
    );
  end if;

  v_games_after_a := v_current_a.games_played + 1;
  v_games_after_b := v_current_b.games_played + 1;

  update public.rating set
      rating = p_rating_after_a,
      rating_deviation = p_rating_deviation_after_a,
      volatility = p_volatility_after_a,
      games_played = v_games_after_a,
      updated_at = statement_timestamp()
    where account_id = p_account_id_a and format_id = p_format_id;

  update public.rating set
      rating = p_rating_after_b,
      rating_deviation = p_rating_deviation_after_b,
      volatility = p_volatility_after_b,
      games_played = v_games_after_b,
      updated_at = statement_timestamp()
    where account_id = p_account_id_b and format_id = p_format_id;

  insert into public.rating_history (
    match_id, format_id, account_id, opponent_account_id, score,
    rating_before, rating_deviation_before, volatility_before,
    rating_after, rating_deviation_after, volatility_after, games_played_after
  ) values (
    p_match_id, p_format_id, p_account_id_a, p_account_id_b, p_score_a,
    p_expected_rating_a, p_expected_rating_deviation_a, p_expected_volatility_a,
    p_rating_after_a, p_rating_deviation_after_a, p_volatility_after_a, v_games_after_a
  );

  insert into public.rating_history (
    match_id, format_id, account_id, opponent_account_id, score,
    rating_before, rating_deviation_before, volatility_before,
    rating_after, rating_deviation_after, volatility_after, games_played_after
  ) values (
    p_match_id, p_format_id, p_account_id_b, p_account_id_a, p_score_b,
    p_expected_rating_b, p_expected_rating_deviation_b, p_expected_volatility_b,
    p_rating_after_b, p_rating_deviation_after_b, p_volatility_after_b, v_games_after_b
  );

  return jsonb_build_object(
    'state', 'recorded',
    'rating_a', jsonb_build_object(
      'rating', p_rating_after_a,
      'rating_deviation', p_rating_deviation_after_a,
      'volatility', p_volatility_after_a,
      'games_played', v_games_after_a
    ),
    'rating_b', jsonb_build_object(
      'rating', p_rating_after_b,
      'rating_deviation', p_rating_deviation_after_b,
      'volatility', p_volatility_after_b,
      'games_played', v_games_after_b
    )
  );
end;
$$;

revoke all on function public.record_match_rating_result(
  text, text,
  uuid, double precision, double precision, double precision, bigint, numeric,
  double precision, double precision, double precision,
  uuid, double precision, double precision, double precision, bigint, numeric,
  double precision, double precision, double precision
) from public, anon, authenticated, service_role;

grant execute on function public.record_match_rating_result(
  text, text,
  uuid, double precision, double precision, double precision, bigint, numeric,
  double precision, double precision, double precision,
  uuid, double precision, double precision, double precision, bigint, numeric,
  double precision, double precision, double precision
) to service_role;
