import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  DUEL_SPACE_PRESENCE_TTL_MS,
  DUEL_SPACE_DEFAULT_ID,
  type DuelSpaceDO,
} from '../src/duelspace/duelSpaceDurableObject';

type DuelSpaceStub = DurableObjectStub<DuelSpaceDO>;

function duelSpace(): DuelSpaceStub {
  return env.DUEL_SPACE_DO.get(env.DUEL_SPACE_DO.idFromName(DUEL_SPACE_DEFAULT_ID));
}

describe('OLG-400 DuelSpaceDO', () => {
  it('exact input schemaをfail closedに検証する', async () => {
    const stub = duelSpace();
    const outcomes: string[] = [];
    for (const input of [
      { accountId: 'not-a-uuid' },
      { accountId: crypto.randomUUID(), extra: true },
      {},
    ]) {
      try {
        await stub.enter(input as never);
        outcomes.push('accepted');
      } catch (error) {
        outcomes.push(error instanceof Error ? error.message : 'unknown');
      }
    }
    expect(outcomes).toEqual([
      'DUEL_SPACE_ACTION_INPUT_INVALID',
      'DUEL_SPACE_ACTION_INPUT_INVALID',
      'DUEL_SPACE_ACTION_INPUT_INVALID',
    ]);
  });

  it('固定NPCカタログを常に返す', async () => {
    const stub = duelSpace();
    const accountId = crypto.randomUUID();
    const result = await stub.enter({ accountId });
    const npcActors = result.actors.filter((actor) => actor.actorKind === 'npc');
    expect(npcActors).toHaveLength(4);
    for (const actor of npcActors) {
      expect(actor.status).toBe('open');
      expect(actor.interactions).toEqual(['battle']);
    }
    expect(npcActors.map((actor) => actor.actorId)).toEqual([
      'npc-slash',
      'npc-frost',
      'npc-choir',
      'npc-spear',
    ]);
  });

  it('enterした本人はplayer一覧に含めず、他アカウントは非識別な表示名で見える', async () => {
    const stub = duelSpace();
    const self = crypto.randomUUID();
    const other = crypto.randomUUID();

    const afterSelf = await stub.enter({ accountId: self });
    expect(afterSelf.actors.some((actor) => actor.actorKind === 'player')).toBe(false);

    const afterOther = await stub.enter({ accountId: other });
    const playerActors = afterOther.actors.filter((actor) => actor.actorKind === 'player');
    expect(playerActors).toHaveLength(1);
    expect(playerActors[0]!.actorId).toMatch(/^player-[0-9a-f]{8}$/);
    expect(playerActors[0]!.displayName).not.toContain(self);
    expect(playerActors[0]!.displayName).not.toContain(other);
    expect(playerActors[0]!.status).toBe('open');
    expect(playerActors[0]!.interactions).toEqual([]);

    // 自分自身から見た自分自身も、他人視点でも、常にplayer一覧から除外される。
    const again = await stub.enter({ accountId: self });
    expect(again.actors.some((actor) => actor.actorKind === 'player')).toBe(false);
  });

  it('leaveすると即座にplayer一覧から消える', async () => {
    const stub = duelSpace();
    const viewer = crypto.randomUUID();
    const target = crypto.randomUUID();

    await stub.enter({ accountId: target });
    const before = await stub.enter({ accountId: viewer });
    expect(before.actors.filter((actor) => actor.actorKind === 'player')).toHaveLength(1);

    await stub.leave({ accountId: target });
    const after = await stub.enter({ accountId: viewer });
    expect(after.actors.filter((actor) => actor.actorKind === 'player')).toHaveLength(0);
  });

  it('TTLを過ぎたpresenceは自然にplayer一覧から消える', async () => {
    const stub = duelSpace();
    const viewer = crypto.randomUUID();
    const stale = crypto.randomUUID();

    await stub.enter({ accountId: stale });
    await runInDurableObject(stub, async (_instance, state) => {
      const stored = (await state.storage.get('duel-space-presence-v1')) as Record<
        string,
        { lastSeenEpochMs: number }
      >;
      stored[stale] = { lastSeenEpochMs: Date.now() - DUEL_SPACE_PRESENCE_TTL_MS - 1 };
      await state.storage.put('duel-space-presence-v1', stored);
    });

    const seen = await stub.enter({ accountId: viewer });
    expect(seen.actors.filter((actor) => actor.actorKind === 'player')).toHaveLength(0);
  });
});
