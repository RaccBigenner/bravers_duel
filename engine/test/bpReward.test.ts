/**
 * 共通試合報酬(BP)計算のテスト — OLG-206
 * 仕様: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 6.2「初期の仮パラメータ」
 */
import { describe, expect, it } from 'vitest';
import {
  COMMON_MATCH_COMPLETION_BP,
  COMMON_MATCH_DRAW_BONUS_BP,
  COMMON_MATCH_WIN_BONUS_BP,
  NORMAL_MATCH_DAILY_CAP_BP,
  TOURNAMENT_DAILY_CAP_BP,
  baseMatchReward,
  buildMatchRewardIdempotencyKey,
  calculateMatchBpReward,
  jstDailyResetKey,
  repetitionMultiplier,
} from '../src/bpReward';

describe('baseMatchReward', () => {
  it('勝者は完走18+勝利加算6=24 BP', () => {
    expect(baseMatchReward('win')).toBe(COMMON_MATCH_COMPLETION_BP + COMMON_MATCH_WIN_BONUS_BP);
    expect(baseMatchReward('win')).toBe(24);
  });

  it('引き分けは両者とも完走18+引き分け加算3=21 BP', () => {
    expect(baseMatchReward('draw')).toBe(COMMON_MATCH_COMPLETION_BP + COMMON_MATCH_DRAW_BONUS_BP);
    expect(baseMatchReward('draw')).toBe(21);
  });

  it('敗者は完走18 BPのみ', () => {
    expect(baseMatchReward('loss')).toBe(COMMON_MATCH_COMPLETION_BP);
    expect(baseMatchReward('loss')).toBe(18);
  });
});

describe('repetitionMultiplier', () => {
  it('ルームは1〜3戦目が満額、4〜5戦目が半額、6戦目以降は0', () => {
    expect(repetitionMultiplier('room', 0)).toBe(1); // 1戦目
    expect(repetitionMultiplier('room', 2)).toBe(1); // 3戦目
    expect(repetitionMultiplier('room', 3)).toBe(0.5); // 4戦目
    expect(repetitionMultiplier('room', 4)).toBe(0.5); // 5戦目
    expect(repetitionMultiplier('room', 5)).toBe(0); // 6戦目
    expect(repetitionMultiplier('room', 100)).toBe(0);
  });

  it('自動マッチ(quick/duel_space_pvp)は1〜5戦目が満額、6〜10戦目が半額、11戦目以降は0', () => {
    for (const kind of ['quick', 'duel_space_pvp'] as const) {
      expect(repetitionMultiplier(kind, 4)).toBe(1); // 5戦目
      expect(repetitionMultiplier(kind, 5)).toBe(0.5); // 6戦目
      expect(repetitionMultiplier(kind, 9)).toBe(0.5); // 10戦目
      expect(repetitionMultiplier(kind, 10)).toBe(0); // 11戦目
    }
  });

  it('同じNPC Tierは1〜3戦目が満額、4〜5戦目が半額、6戦目以降は0', () => {
    expect(repetitionMultiplier('npc', 2)).toBe(1);
    expect(repetitionMultiplier('npc', 3)).toBe(0.5);
    expect(repetitionMultiplier('npc', 5)).toBe(0);
  });

  it('大会(tournament)は設計書に逓減の定めが無いため常に満額', () => {
    expect(repetitionMultiplier('tournament', 0)).toBe(1);
    expect(repetitionMultiplier('tournament', 999)).toBe(1);
  });

  it('負の回数や非整数は拒否する', () => {
    expect(() => repetitionMultiplier('room', -1)).toThrow();
    expect(() => repetitionMultiplier('room', 1.5)).toThrow();
  });
});

describe('calculateMatchBpReward', () => {
  it('初回の勝利は満額24 BP、上限には引っかからない', () => {
    const result = calculateMatchBpReward({
      matchKind: 'room',
      outcome: 'win',
      priorPairCompletionsToday: 0,
      priorPoolRewardBpToday: 0,
    });
    expect(result.baseReward).toBe(24);
    expect(result.repetitionMultiplier).toBe(1);
    expect(result.rewardBeforeCap).toBe(24);
    expect(result.grantedBp).toBe(24);
    expect(result.cappedByDailyLimit).toBe(false);
  });

  it('同一ペア4戦目(半額)は四捨五入で12 BPになる', () => {
    const result = calculateMatchBpReward({
      matchKind: 'room',
      outcome: 'win',
      priorPairCompletionsToday: 3, // 4戦目
      priorPoolRewardBpToday: 0,
    });
    expect(result.repetitionMultiplier).toBe(0.5);
    expect(result.rewardBeforeCap).toBe(12); // 24 * 0.5
    expect(result.grantedBp).toBe(12);
  });

  it('引き分けの半額(21*0.5=10.5)は四捨五入で11 BPになる', () => {
    const result = calculateMatchBpReward({
      matchKind: 'npc',
      outcome: 'draw',
      priorPairCompletionsToday: 3, // 4戦目=半額
      priorPoolRewardBpToday: 0,
    });
    expect(result.rewardBeforeCap).toBe(11); // Math.round(10.5)
  });

  it('同一ペア6戦目以降は0 BP', () => {
    const result = calculateMatchBpReward({
      matchKind: 'room',
      outcome: 'win',
      priorPairCompletionsToday: 5, // 6戦目
      priorPoolRewardBpToday: 0,
    });
    expect(result.rewardBeforeCap).toBe(0);
    expect(result.grantedBp).toBe(0);
    expect(result.cappedByDailyLimit).toBe(false); // 上限ではなく逓減で0
  });

  it('日次上限240 BPに残り10しかなければ10だけ付与し切り詰められたと分かる', () => {
    const result = calculateMatchBpReward({
      matchKind: 'quick',
      outcome: 'win', // 24 BP相当
      priorPairCompletionsToday: 0,
      priorPoolRewardBpToday: NORMAL_MATCH_DAILY_CAP_BP - 10,
    });
    expect(result.rewardBeforeCap).toBe(24);
    expect(result.grantedBp).toBe(10);
    expect(result.cappedByDailyLimit).toBe(true);
  });

  it('日次上限に既に達していれば0 BP', () => {
    const result = calculateMatchBpReward({
      matchKind: 'quick',
      outcome: 'win',
      priorPairCompletionsToday: 0,
      priorPoolRewardBpToday: NORMAL_MATCH_DAILY_CAP_BP,
    });
    expect(result.grantedBp).toBe(0);
    expect(result.cappedByDailyLimit).toBe(true);
  });

  it('大会(tournament)は通常プール240 BPではなく120 BP/日を見る', () => {
    const result = calculateMatchBpReward({
      matchKind: 'tournament',
      outcome: 'win',
      priorPairCompletionsToday: 0,
      priorPoolRewardBpToday: TOURNAMENT_DAILY_CAP_BP - 5,
    });
    expect(result.rewardBeforeCap).toBe(24);
    expect(result.grantedBp).toBe(5);
    expect(result.cappedByDailyLimit).toBe(true);
  });

  it('負の累計プールBPは拒否する', () => {
    expect(() =>
      calculateMatchBpReward({
        matchKind: 'room',
        outcome: 'win',
        priorPairCompletionsToday: 0,
        priorPoolRewardBpToday: -1,
      }),
    ).toThrow();
  });
});

describe('jstDailyResetKey', () => {
  it('04:00 JST ちょうどから新しい営業日キーになる', () => {
    // 2026-08-08 04:00:00 JST = 2026-08-07T19:00:00Z
    const atReset = Date.parse('2026-08-07T19:00:00.000Z');
    expect(jstDailyResetKey(atReset)).toBe('2026-08-08');
  });

  it('04:00 JSTの1ms前は前日の営業日キーのまま', () => {
    const justBefore = Date.parse('2026-08-07T18:59:59.999Z');
    expect(jstDailyResetKey(justBefore)).toBe('2026-08-07');
  });

  it('正午JSTは当日のキーになる', () => {
    // 2026-08-08 12:00:00 JST = 2026-08-08T03:00:00Z
    const noon = Date.parse('2026-08-08T03:00:00.000Z');
    expect(jstDailyResetKey(noon)).toBe('2026-08-08');
  });
});

describe('buildMatchRewardIdempotencyKey', () => {
  it('match_id + account_id + reward_policy_version を連結する', () => {
    expect(buildMatchRewardIdempotencyKey('match_1', 'acct_9', 2)).toBe('match_1:acct_9:v2');
  });

  it('同じ入力からは常に同じキーになる（冪等化の前提）', () => {
    const a = buildMatchRewardIdempotencyKey('match_1', 'acct_9', 2);
    const b = buildMatchRewardIdempotencyKey('match_1', 'acct_9', 2);
    expect(a).toBe(b);
  });

  it('matchId/accountIdが空、versionが不正なら拒否する', () => {
    expect(() => buildMatchRewardIdempotencyKey('', 'acct_9', 1)).toThrow();
    expect(() => buildMatchRewardIdempotencyKey('match_1', '', 1)).toThrow();
    expect(() => buildMatchRewardIdempotencyKey('match_1', 'acct_9', 0)).toThrow();
  });
});
