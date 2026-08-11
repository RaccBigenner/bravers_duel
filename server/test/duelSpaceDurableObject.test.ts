import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  DUEL_SPACE_PRESENCE_TTL_MS,
  type DuelSpaceDO,
} from '../src/duelspace/duelSpaceDurableObject';

type DuelSpaceStub = DurableObjectStub<DuelSpaceDO>;

// 本番は`DUEL_SPACE_DEFAULT_ID`固定の単一スペースだが、DO自体はnameを検証しない
// （単一インスタンス運用のため、Roomのようなname衝突対策が不要）。testはtestごとに
// 別nameを使い、DO storageがtest間で共有され続けないようにする。
function duelSpace(name = crypto.randomUUID()): DuelSpaceStub {
  return env.DUEL_SPACE_DO.get(env.DUEL_SPACE_DO.idFromName(name));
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

    // otherがenterした時点でself+otherの2人が在室。otherの視点は自分自身(other)を除外し、
    // selfの匿名actorだけが見える。
    const seenByOther = await stub.enter({ accountId: other });
    const selfAsSeenByOther = seenByOther.actors.filter((actor) => actor.actorKind === 'player');
    expect(selfAsSeenByOther).toHaveLength(1);
    const selfActor = selfAsSeenByOther[0]!;
    expect(selfActor.actorId).toMatch(/^player-[0-9a-f]{8}$/);
    expect(selfActor.displayName).not.toContain(self);
    expect(selfActor.displayName).not.toContain(other);
    expect(selfActor.status).toBe('open');
    expect(selfActor.interactions).toEqual([]);

    // selfが再度enterすると、自分自身(self)は除外され、otherの匿名actorだけが見える。
    const seenBySelf = await stub.enter({ accountId: self });
    const otherAsSeenBySelf = seenBySelf.actors.filter((actor) => actor.actorKind === 'player');
    expect(otherAsSeenBySelf).toHaveLength(1);
    const otherActor = otherAsSeenBySelf[0]!;

    // self≠otherなので異なるaccountIdは異なる匿名actorIdになる。
    expect(otherActor.actorId).not.toBe(selfActor.actorId);

    // 同じaccountId(other)は常に同じactorId/表示名になる（決定的導出）。再度otherがenterしても
    // 自分自身は除外されたままselfの匿名actorが変わらないことで間接的に確認する。
    const seenByOtherAgain = await stub.enter({ accountId: other });
    const selfAsSeenByOtherAgain = seenByOtherAgain.actors.filter((actor) => actor.actorKind === 'player');
    expect(selfAsSeenByOtherAgain).toEqual([selfActor]);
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
