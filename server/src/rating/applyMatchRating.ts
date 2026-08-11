/**
 * OLG-404: PvP対戦結果からGlicko-2レートを計算し、rating storeへ確定させる橋渡し。
 *
 * MatchDO（match_kind==='pvp'）が対戦を終端させた時点で持っているwinner seat(0/1/null)を
 * そのままこの関数へ渡すことを想定する。DB側はCAS（record_match_rating_result）なので、
 * 他の同時更新とぶつかった場合は現在値で再計算して有限回リトライする。
 *
 * NPC戦（match_kind==='npc'）はレート対象外（設計4.2「登録済みアカウントのみ」「NPCを
 * 人間として偽装しない」）。呼び出し側がpvp判定してから呼ぶ責務を持つ。
 */
import { applyGlicko2MatchResult, type Glicko2MatchScore } from './glicko2';
import type { RatingSnapshot, RatingStore } from './ratingStore';

export interface PvpMatchRatingResultInput {
  matchId: string;
  formatId: string;
  accountIdA: string;
  accountIdB: string;
  /** MatchDOのwinner: 0=A（player-1）勝ち, 1=B（player-2）勝ち, null=引き分け。
   * TIMEOUT敗北も設計4.2により通常の敗北と同じに扱うため、呼び出し側で特別扱いせず渡す。 */
  winnerSeat: 0 | 1 | null;
}

export interface PvpMatchRatingResultOutcome {
  ratingA: RatingSnapshot;
  ratingB: RatingSnapshot;
}

/** state_mismatch（他の同時更新との衝突）を再計算して再試行する上限回数。 */
const MAX_ATTEMPTS = 5;

export class RatingUpdateConflictError extends Error {
  constructor() {
    super('RATING_UPDATE_CONFLICT_RETRY_EXHAUSTED');
    this.name = 'RatingUpdateConflictError';
  }
}

function scoreFromWinnerSeat(winnerSeat: 0 | 1 | null, seat: 0 | 1): Glicko2MatchScore {
  if (winnerSeat === null) return 0.5;
  return winnerSeat === seat ? 1 : 0;
}

export async function applyPvpMatchResultToRating(
  store: RatingStore,
  input: PvpMatchRatingResultInput,
): Promise<PvpMatchRatingResultOutcome> {
  if (input.accountIdA === input.accountIdB) {
    throw new RangeError('accountIdA and accountIdB must differ (self-match cannot be rated)');
  }
  if (input.winnerSeat !== 0 && input.winnerSeat !== 1 && input.winnerSeat !== null) {
    throw new RangeError('winnerSeat must be 0, 1, or null');
  }

  const scoreA = scoreFromWinnerSeat(input.winnerSeat, 0);
  const scoreB = scoreFromWinnerSeat(input.winnerSeat, 1);

  let expectedA = await store.getRating(input.accountIdA, input.formatId);
  let expectedB = await store.getRating(input.accountIdB, input.formatId);

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const updated = applyGlicko2MatchResult(expectedA, expectedB, scoreA);
    const result = await store.recordMatchResult({
      matchId: input.matchId,
      formatId: input.formatId,
      accountIdA: input.accountIdA,
      expectedA,
      scoreA,
      afterA: updated.a,
      accountIdB: input.accountIdB,
      expectedB,
      scoreB,
      afterB: updated.b,
    });
    if (result.outcome === 'recorded' || result.outcome === 'replay') {
      return { ratingA: result.ratingA, ratingB: result.ratingB };
    }
    // state_mismatch: 現在値をそのまま次回のexpectedへ使い、Glicko-2計算をやり直す。
    expectedA = result.ratingA;
    expectedB = result.ratingB;
  }
  throw new RatingUpdateConflictError();
}
