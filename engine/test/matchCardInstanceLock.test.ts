/**
 * OLG-201 match lock対象決定ロジックのテスト。
 * 仕様: docs/ONLINE_IMPLEMENTATION_BACKLOG.md 6章「OLG-201 card instance発行/lock」
 */
import { describe, expect, it } from 'vitest';
import {
  planMatchCardInstanceLock,
  type OwnedCardInstanceSummary,
} from '../src/matchCardInstanceLock';

const CHAR_A = '1-C001-A';
const CHAR_B = '1-C002-A';
const CHAR_C = '1-C003-A';
const SKILL_X = '1-S001-A';
const SKILL_Y = '1-S002-A';

function deck(characterIds: string[], cardIds: string[]) {
  return { characterIds, cardIds };
}

function instance(instanceId: string, printingId: string, state = 'AVAILABLE'): OwnedCardInstanceSummary {
  return { instanceId, printingId, state };
}

describe('planMatchCardInstanceLock', () => {
  it('デッキ枚数ぶんちょうどAVAILABLE個体があれば全部lock対象になる', () => {
    const owned = [
      instance('i-char-a', CHAR_A),
      instance('i-char-b', CHAR_B),
      instance('i-char-c', CHAR_C),
      instance('i-skill-x1', SKILL_X),
      instance('i-skill-x2', SKILL_X),
    ];
    const result = planMatchCardInstanceLock(
      deck([CHAR_A, CHAR_B, CHAR_C], [SKILL_X, SKILL_X]),
      owned,
    );
    expect(result.outcome).toBe('ok');
    if (result.outcome !== 'ok') throw new Error('unreachable');
    expect(result.instanceIds.sort()).toEqual(
      ['i-char-a', 'i-char-b', 'i-char-c', 'i-skill-x1', 'i-skill-x2'].sort(),
    );
  });

  it('AVAILABLEな個体が必要枚数に足りなければ部分lockせずinsufficient_instancesを返す', () => {
    const owned = [instance('i-char-a', CHAR_A), instance('i-skill-x1', SKILL_X)];
    const result = planMatchCardInstanceLock(
      deck([CHAR_A, CHAR_B], [SKILL_X, SKILL_X]),
      owned,
    );
    expect(result.outcome).toBe('insufficient_instances');
    if (result.outcome !== 'insufficient_instances') throw new Error('unreachable');
    expect(result.shortfalls).toEqual([
      { printingId: CHAR_B, required: 1, available: 0 },
      { printingId: SKILL_X, required: 2, available: 1 },
    ]);
  });

  it('MATCH_LOCKED/TRADE_ESCROW/FROZEN状態の個体は候補から除外される(fail closed)', () => {
    const owned = [
      instance('i-char-a-locked', CHAR_A, 'MATCH_LOCKED'),
      instance('i-char-a-escrow', CHAR_A, 'TRADE_ESCROW'),
      instance('i-char-a-frozen', CHAR_A, 'FROZEN'),
      instance('i-char-a-available', CHAR_A, 'AVAILABLE'),
    ];
    const okResult = planMatchCardInstanceLock(deck([CHAR_A], []), owned);
    expect(okResult).toEqual({ outcome: 'ok', instanceIds: ['i-char-a-available'] });

    const shortResult = planMatchCardInstanceLock(deck([CHAR_A, CHAR_A], []), owned);
    expect(shortResult).toEqual({
      outcome: 'insufficient_instances',
      shortfalls: [{ printingId: CHAR_A, required: 2, available: 1 }],
    });
  });

  it('所持一覧の並び順に依存せずinstanceId昇順で決定論的に選ぶ', () => {
    const forward = [instance('i-a', SKILL_Y), instance('i-b', SKILL_Y), instance('i-c', SKILL_Y)];
    const shuffled = [instance('i-c', SKILL_Y), instance('i-a', SKILL_Y), instance('i-b', SKILL_Y)];

    const fromForward = planMatchCardInstanceLock(deck([], [SKILL_Y, SKILL_Y]), forward);
    const fromShuffled = planMatchCardInstanceLock(deck([], [SKILL_Y, SKILL_Y]), shuffled);

    expect(fromForward).toEqual({ outcome: 'ok', instanceIds: ['i-a', 'i-b'] });
    expect(fromShuffled).toEqual({ outcome: 'ok', instanceIds: ['i-a', 'i-b'] });
  });

  it('空デッキ(characterIds/cardIdsどちらも空)ならinstanceIds空でok', () => {
    const result = planMatchCardInstanceLock(deck([], []), [instance('i-x', SKILL_X)]);
    expect(result).toEqual({ outcome: 'ok', instanceIds: [] });
  });
});
