/**
 * 共通試合報酬(BP)の計算 — OLG-206「共通18/+6 BP、日次上限、反復逓減」
 *
 * 仕様: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 6.2「初期の仮パラメータ」
 * - 報酬対象試合の正常完走: 両者18 BP、勝利加算: 勝者+6 BP、引き分け加算: 両者+3 BP
 * - 反復対策: ルーム同一ペアは1〜3戦満額/4〜5戦半額/6戦目以降0、
 *   自動マッチ同一ペアは1〜5戦満額/6〜10戦半額/11戦目以降0、
 *   同じNPC Tierは1〜3戦満額/4〜5戦半額/6戦目以降0
 * - 日次上限: 通常試合報酬240 BP/日、大会完走/順位ボーナス120 BP/日、リセットは毎日04:00 JST
 * - 冪等化: `match_id + account_id + reward_policy_version`
 *
 * ここは所持/BP台帳(OLG-200)・NPC戦/PvP本体には触れない。「今日ここまでの実績」を渡されて
 * 「今回いくら払うか」だけを返す純粋関数。台帳への反映・DB永続化・報酬成立可否の判定
 * （投了/切断/AFKによる無報酬など）は呼び出し側(server)の仕事。
 *
 * 表の数値は設計書で「仮値、本番値はβログで調整する」と明記されている。丸め規則は
 * 設計書に明記が無いため、四捨五入(Math.round)を暫定採用している。
 */

/** 共通試合報酬の対象となる試合の種類 */
export const REWARD_MATCH_KINDS = ['quick', 'duel_space_pvp', 'room', 'npc', 'tournament'] as const;
export type RewardMatchKind = (typeof REWARD_MATCH_KINDS)[number];

export type MatchOutcome = 'win' | 'loss' | 'draw';

/** 完走報酬 */
export const COMMON_MATCH_COMPLETION_BP = 18;
/** 勝者だけに付く加算 */
export const COMMON_MATCH_WIN_BONUS_BP = 6;
/** 引き分け時に両者へ付く加算 */
export const COMMON_MATCH_DRAW_BONUS_BP = 3;

/** 通常試合報酬(クイック/デュエルスペースPvP/ルーム/NPC)の日次上限 */
export const NORMAL_MATCH_DAILY_CAP_BP = 240;
/** 大会完走/順位ボーナスの日次上限（この関数のtournament枠はここを見る） */
export const TOURNAMENT_DAILY_CAP_BP = 120;

/** 日次リセット時刻(JST) */
export const DAILY_RESET_HOUR_JST = 4;

interface RepetitionTier {
  /** この回数まで満額(この回数を含む) */
  fullUntil: number;
  /** この回数まで半額(この回数を含む)。これを超えると0 */
  halfUntil: number;
}

/** matchKind別の反復逓減の段（tournamentは設計書に逓減の定めが無いため対象外） */
const REPETITION_TIERS: Partial<Record<RewardMatchKind, RepetitionTier>> = {
  room: { fullUntil: 3, halfUntil: 5 },
  quick: { fullUntil: 5, halfUntil: 10 },
  duel_space_pvp: { fullUntil: 5, halfUntil: 10 },
  npc: { fullUntil: 3, halfUntil: 5 },
};

/**
 * 同一ペア(またはNPC同一Tier)反復による倍率を返す。
 * @param priorPairCompletionsToday 今日この相手/Tierとすでに完走した回数（今回の試合を含まない）
 */
export function repetitionMultiplier(
  matchKind: RewardMatchKind,
  priorPairCompletionsToday: number,
): number {
  if (priorPairCompletionsToday < 0 || !Number.isInteger(priorPairCompletionsToday)) {
    throw new Error(`priorPairCompletionsTodayは0以上の整数にしてください: ${priorPairCompletionsToday}`);
  }
  const tier = REPETITION_TIERS[matchKind];
  if (!tier) {
    // tournament: 設計書に逓減の定めが無いので常に満額（上限は別途120 BP/日で効く）
    return 1;
  }
  const ordinal = priorPairCompletionsToday + 1; // 今回が何戦目にあたるか
  if (ordinal <= tier.fullUntil) return 1;
  if (ordinal <= tier.halfUntil) return 0.5;
  return 0;
}

/** 逓減前の基礎報酬（完走+勝敗加算） */
export function baseMatchReward(outcome: MatchOutcome): number {
  switch (outcome) {
    case 'win':
      return COMMON_MATCH_COMPLETION_BP + COMMON_MATCH_WIN_BONUS_BP;
    case 'draw':
      return COMMON_MATCH_COMPLETION_BP + COMMON_MATCH_DRAW_BONUS_BP;
    case 'loss':
      return COMMON_MATCH_COMPLETION_BP;
  }
}

export interface RewardCalcInput {
  matchKind: RewardMatchKind;
  outcome: MatchOutcome;
  /** 今日この相手/Tierとすでに完走した回数（今回を含まない）。room/quick/duel_space_pvp/npcで使う */
  priorPairCompletionsToday: number;
  /**
   * 今日すでにこのmatchKindが属する日次上限プールへ積み上がっているBP（今回を含まない）。
   * room/quick/duel_space_pvp/npcはNORMAL_MATCH_DAILY_CAP_BP(240)を共有し、
   * tournamentはTOURNAMENT_DAILY_CAP_BP(120)を見る。
   */
  priorPoolRewardBpToday: number;
}

export interface RewardCalcResult {
  /** 逓減適用前の基礎報酬 */
  baseReward: number;
  /** 同一ペア/Tier反復による倍率(1 / 0.5 / 0) */
  repetitionMultiplier: number;
  /** 日次上限適用前、逓減後の報酬 */
  rewardBeforeCap: number;
  /** 実際に付与するBP（日次上限適用後） */
  grantedBp: number;
  /** 日次上限で切り詰められたか */
  cappedByDailyLimit: boolean;
}

function dailyCapFor(matchKind: RewardMatchKind): number {
  return matchKind === 'tournament' ? TOURNAMENT_DAILY_CAP_BP : NORMAL_MATCH_DAILY_CAP_BP;
}

/** 1試合分の共通報酬を計算する。報酬成立条件(投了/切断/AFKで無報酬など)の判定は行わない */
export function calculateMatchBpReward(input: RewardCalcInput): RewardCalcResult {
  const { matchKind, outcome, priorPairCompletionsToday, priorPoolRewardBpToday } = input;
  if (priorPoolRewardBpToday < 0) {
    throw new Error(`priorPoolRewardBpTodayは0以上にしてください: ${priorPoolRewardBpToday}`);
  }
  const base = baseMatchReward(outcome);
  const multiplier = repetitionMultiplier(matchKind, priorPairCompletionsToday);
  const rewardBeforeCap = Math.round(base * multiplier);

  const cap = dailyCapFor(matchKind);
  const remainingCap = Math.max(0, cap - priorPoolRewardBpToday);
  const grantedBp = Math.min(rewardBeforeCap, remainingCap);

  return {
    baseReward: base,
    repetitionMultiplier: multiplier,
    rewardBeforeCap,
    grantedBp,
    cappedByDailyLimit: grantedBp < rewardBeforeCap,
  };
}

const MS_PER_HOUR = 3600_000;
/** JST(UTC+9)と、日次リセット時刻(04:00 JST)の差 */
const JST_RESET_SHIFT_MS = 9 * MS_PER_HOUR - DAILY_RESET_HOUR_JST * MS_PER_HOUR;

/**
 * 04:00 JSTを境に切り替わる「営業日キー」(`YYYY-MM-DD`、JST基準)を返す。
 * 例: JST 2026-08-08 03:59:59 は前日キー"2026-08-07"、2026-08-08 04:00:00は"2026-08-08"。
 */
export function jstDailyResetKey(epochMs: number): string {
  const shifted = new Date(epochMs + JST_RESET_SHIFT_MS);
  return shifted.toISOString().slice(0, 10);
}

/** `match_id + account_id + reward_policy_version` で報酬付与を冪等化するキー */
export function buildMatchRewardIdempotencyKey(
  matchId: string,
  accountId: string,
  rewardPolicyVersion: number,
): string {
  if (!matchId || !accountId) {
    throw new Error('matchId/accountIdは空にできません');
  }
  if (!Number.isInteger(rewardPolicyVersion) || rewardPolicyVersion < 1) {
    throw new Error(`rewardPolicyVersionは1以上の整数にしてください: ${rewardPolicyVersion}`);
  }
  return `${matchId}:${accountId}:v${rewardPolicyVersion}`;
}
