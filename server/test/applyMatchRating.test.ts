import { describe, expect, it, vi } from 'vitest';
import { GLICKO2_INITIAL_RATING } from '../src/rating/glicko2';
import { RatingUpdateConflictError, applyPvpMatchResultToRating } from '../src/rating/applyMatchRating';
import type { RatingSnapshot, RatingStore } from '../src/rating/ratingStore';

const ACCOUNT_A = 'account-a';
const ACCOUNT_B = 'account-b';
const INITIAL: RatingSnapshot = { ...GLICKO2_INITIAL_RATING, gamesPlayed: 0 };

function fakeStore(overrides: Partial<RatingStore> = {}): RatingStore {
  return {
    getRating: vi.fn(async () => INITIAL),
    recordMatchResult: vi.fn(async () => {
      throw new Error('not implemented');
    }),
    ...overrides,
  };
}

describe('OLG-404 applyPvpMatchResultToRating', () => {
  it('Aが勝ったらAのratingが上がりBは下がる（1回のRPCで確定）', async () => {
    const recordMatchResult = vi.fn(async (input) => ({
      outcome: 'recorded' as const,
      ratingA: { ...input.afterA, gamesPlayed: 1 },
      ratingB: { ...input.afterB, gamesPlayed: 1 },
    }));
    const store = fakeStore({ recordMatchResult });

    const result = await applyPvpMatchResultToRating(store, {
      matchId: 'pvp-1',
      formatId: 'FREE_V1',
      accountIdA: ACCOUNT_A,
      accountIdB: ACCOUNT_B,
      winnerSeat: 0,
    });

    expect(recordMatchResult).toHaveBeenCalledTimes(1);
    expect(result.ratingA.rating).toBeGreaterThan(INITIAL.rating);
    expect(result.ratingB.rating).toBeLessThan(INITIAL.rating);
    expect(result.ratingA.gamesPlayed).toBe(1);
  });

  it('引き分け(winnerSeat: null)はscore 0.5/0.5でRPCへ渡す', async () => {
    const recordMatchResult = vi.fn(async (input) => ({
      outcome: 'recorded' as const,
      ratingA: { ...input.afterA, gamesPlayed: 1 },
      ratingB: { ...input.afterB, gamesPlayed: 1 },
    }));
    const store = fakeStore({ recordMatchResult });

    await applyPvpMatchResultToRating(store, {
      matchId: 'pvp-2',
      formatId: 'FREE_V1',
      accountIdA: ACCOUNT_A,
      accountIdB: ACCOUNT_B,
      winnerSeat: null,
    });

    const call = recordMatchResult.mock.calls[0][0];
    expect(call.scoreA).toBe(0.5);
    expect(call.scoreB).toBe(0.5);
  });

  it('replayはrecordedと同じくそのまま結果を返す（1回のRPCで確定）', async () => {
    const recordMatchResult = vi.fn(async (input) => ({
      outcome: 'replay' as const,
      ratingA: { ...input.afterA, gamesPlayed: 3 },
      ratingB: { ...input.afterB, gamesPlayed: 5 },
    }));
    const store = fakeStore({ recordMatchResult });

    const result = await applyPvpMatchResultToRating(store, {
      matchId: 'pvp-3',
      formatId: 'FREE_V1',
      accountIdA: ACCOUNT_A,
      accountIdB: ACCOUNT_B,
      winnerSeat: 1,
    });

    expect(recordMatchResult).toHaveBeenCalledTimes(1);
    expect(result.ratingA.gamesPlayed).toBe(3);
    expect(result.ratingB.gamesPlayed).toBe(5);
  });

  it('state_mismatchが返ったら現在値で再計算し再試行する', async () => {
    const freshA: RatingSnapshot = { rating: 1550, ratingDeviation: 200, volatility: 0.06, gamesPlayed: 1 };

    const recordMatchResult = vi
      .fn()
      .mockImplementationOnce(async () => ({
        outcome: 'state_mismatch' as const,
        ratingA: freshA,
        ratingB: INITIAL,
      }))
      .mockImplementationOnce(async (input) => ({
        outcome: 'recorded' as const,
        ratingA: { ...input.afterA, gamesPlayed: 2 },
        ratingB: { ...input.afterB, gamesPlayed: 1 },
      }));
    const store = fakeStore({ recordMatchResult });

    const result = await applyPvpMatchResultToRating(store, {
      matchId: 'pvp-4',
      formatId: 'FREE_V1',
      accountIdA: ACCOUNT_A,
      accountIdB: ACCOUNT_B,
      winnerSeat: 0,
    });

    expect(recordMatchResult).toHaveBeenCalledTimes(2);
    // 2回目呼び出しのexpectedAは1回目のmismatch応答(freshA)を使っているはず
    const secondCallInput = recordMatchResult.mock.calls[1][0];
    expect(secondCallInput.expectedA).toEqual(freshA);
    expect(result.ratingA.gamesPlayed).toBe(2);
  });

  it('state_mismatchが上限回数続いたらRatingUpdateConflictErrorを投げる', async () => {
    const recordMatchResult = vi.fn(async () => ({
      outcome: 'state_mismatch' as const,
      ratingA: INITIAL,
      ratingB: INITIAL,
    }));
    const store = fakeStore({ recordMatchResult });

    await expect(
      applyPvpMatchResultToRating(store, {
        matchId: 'pvp-5',
        formatId: 'FREE_V1',
        accountIdA: ACCOUNT_A,
        accountIdB: ACCOUNT_B,
        winnerSeat: 0,
      }),
    ).rejects.toThrow(RatingUpdateConflictError);
    expect(recordMatchResult).toHaveBeenCalledTimes(5);
  });

  it('同一account同士の対戦は自己対戦としてRPCを呼ばず拒否する', async () => {
    const recordMatchResult = vi.fn();
    const store = fakeStore({ recordMatchResult });

    await expect(
      applyPvpMatchResultToRating(store, {
        matchId: 'pvp-6',
        formatId: 'FREE_V1',
        accountIdA: ACCOUNT_A,
        accountIdB: ACCOUNT_A,
        winnerSeat: 0,
      }),
    ).rejects.toThrow(RangeError);
    expect(recordMatchResult).not.toHaveBeenCalled();
  });
});
