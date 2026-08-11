import { describe, expect, it } from 'vitest';
import {
  GLICKO2_INITIAL_RATING,
  GLICKO2_PROVISIONAL_GAME_THRESHOLD,
  applyGlicko2MatchResult,
  isProvisionalRating,
  updateGlicko2Rating,
} from '../src/rating/glicko2';

describe('OLG-404 Glicko-2計算', () => {
  it('Glickman "Example of the Glicko-2 system" の公式worked exampleと一致する', () => {
    // https://www.glicko.net/glicko/glicko2.pdf 「Example calculation」節の数値そのもの。
    const player = { rating: 1500, ratingDeviation: 200, volatility: 0.06 };
    const opponents = [
      { rating: { rating: 1400, ratingDeviation: 30, volatility: 0.06 }, score: 1 as const },
      { rating: { rating: 1550, ratingDeviation: 100, volatility: 0.06 }, score: 0 as const },
      { rating: { rating: 1700, ratingDeviation: 300, volatility: 0.06 }, score: 0 as const },
    ];

    const updated = updateGlicko2Rating(player, opponents);

    expect(updated.rating).toBeCloseTo(1464.06, 1);
    expect(updated.ratingDeviation).toBeCloseTo(151.52, 1);
    expect(updated.volatility).toBeCloseTo(0.05999, 4);
  });

  it('対戦相手0人（rating period不参加）はratingとvolatilityを変えずRDだけ広げる', () => {
    const player = { rating: 1500, ratingDeviation: 200, volatility: 0.06 };
    const updated = updateGlicko2Rating(player, []);
    expect(updated.rating).toBe(1500);
    expect(updated.volatility).toBe(0.06);
    expect(updated.ratingDeviation).toBeGreaterThan(200);
  });

  it('勝った側はratingが上がり、負けた側は下がる', () => {
    const { a, b } = applyGlicko2MatchResult(GLICKO2_INITIAL_RATING, GLICKO2_INITIAL_RATING, 1);
    expect(a.rating).toBeGreaterThan(GLICKO2_INITIAL_RATING.rating);
    expect(b.rating).toBeLessThan(GLICKO2_INITIAL_RATING.rating);
    // 初期値同士の対戦はrating変動が左右対称になる
    expect(a.rating - GLICKO2_INITIAL_RATING.rating).toBeCloseTo(
      GLICKO2_INITIAL_RATING.rating - b.rating,
      6,
    );
  });

  it('引き分け(0.5)は同格同士のratingを変えない', () => {
    const { a, b } = applyGlicko2MatchResult(GLICKO2_INITIAL_RATING, GLICKO2_INITIAL_RATING, 0.5);
    expect(a.rating).toBeCloseTo(GLICKO2_INITIAL_RATING.rating, 6);
    expect(b.rating).toBeCloseTo(GLICKO2_INITIAL_RATING.rating, 6);
  });

  it('applyGlicko2MatchResultは両者ぶんupdateGlicko2Ratingを呼ぶのと同じ結果になる', () => {
    const playerA = { rating: 1620, ratingDeviation: 80, volatility: 0.059 };
    const playerB = { rating: 1480, ratingDeviation: 120, volatility: 0.061 };

    const combined = applyGlicko2MatchResult(playerA, playerB, 0);
    const expectedA = updateGlicko2Rating(playerA, [{ rating: playerB, score: 0 }]);
    const expectedB = updateGlicko2Rating(playerB, [{ rating: playerA, score: 1 }]);

    expect(combined.a).toEqual(expectedA);
    expect(combined.b).toEqual(expectedB);
  });

  it('scoreが0/0.5/1以外なら例外を投げる', () => {
    expect(() =>
      applyGlicko2MatchResult(GLICKO2_INITIAL_RATING, GLICKO2_INITIAL_RATING, 0.3 as never),
    ).toThrow(RangeError);
  });

  it('ratingDeviation/volatilityが0以下なら例外を投げる', () => {
    expect(() =>
      updateGlicko2Rating({ rating: 1500, ratingDeviation: 0, volatility: 0.06 }, []),
    ).toThrow(RangeError);
  });

  it('暫定表示の判定は設計どおり10戦未満', () => {
    expect(isProvisionalRating(0)).toBe(true);
    expect(isProvisionalRating(GLICKO2_PROVISIONAL_GAME_THRESHOLD - 1)).toBe(true);
    expect(isProvisionalRating(GLICKO2_PROVISIONAL_GAME_THRESHOLD)).toBe(false);
  });

  it('初期値は設計どおり rating 1500 / RD 350 / volatility 0.06', () => {
    expect(GLICKO2_INITIAL_RATING).toEqual({ rating: 1500, ratingDeviation: 350, volatility: 0.06 });
  });
});
