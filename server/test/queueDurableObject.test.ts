import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { type QueueDO } from '../src/queue/queueDurableObject';

type QueueStub = DurableObjectStub<QueueDO>;

function queue(name: string): QueueStub {
  return env.QUEUE_DO.get(env.QUEUE_DO.idFromName(name));
}

function principal(
  accountId = crypto.randomUUID(),
  sessionId = crypto.randomUUID(),
  sessionVersion = 1,
) {
  return { accountId, sessionId, sessionVersion };
}

describe('OLG-402 QueueDO', () => {
  it('exact input schemaをfail closedに検証する', async () => {
    const stub = queue('input-invalid');
    const messages = await runInDurableObject(stub, async (instance) => {
      const outcomes: string[] = [];
      for (const input of [
        { accountId: 'not-a-uuid', sessionId: crypto.randomUUID(), sessionVersion: 1 },
        { ...principal(), sessionVersion: 0 },
        { ...principal(), extra: true },
      ]) {
        try {
          await (instance as QueueDO).join(input as never);
          outcomes.push('accepted');
        } catch (error) {
          outcomes.push(error instanceof Error ? error.message : 'unknown');
        }
      }
      return outcomes;
    });
    expect(messages).toEqual([
      'QUEUE_ACTION_INPUT_INVALID',
      'QUEUE_ACTION_INPUT_INVALID',
      'QUEUE_ACTION_INPUT_INVALID',
    ]);
  });

  it('1人目は待機、2人目のjoinで自動的に組まれてmatchId/seedを一度だけ予約する', async () => {
    const stub = queue('pair-basic');
    const first = principal();
    const second = principal();

    const waiting = await stub.join(first);
    expect(waiting.state).toBe('waiting');
    if (waiting.state !== 'waiting') throw new Error('Expected waiting');
    expect(Number.isSafeInteger(waiting.waitingSinceEpochMs)).toBe(true);

    const matchedSecond = await stub.join(second);
    if (matchedSecond.state !== 'matched') throw new Error('Expected matched');
    expect(matchedSecond.seat).toBe('second');
    expect(matchedSecond.matchId).toMatch(/^pvp-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(Number.isSafeInteger(matchedSecond.seed)).toBe(true);

    // 相手側(先に並んでいたfirst)も同じmatchId/seedで、seatは逆(first)になる。
    const matchedFirst = await stub.join(first);
    if (matchedFirst.state !== 'matched') throw new Error('Expected matched');
    expect(matchedFirst.seat).toBe('first');
    expect(matchedFirst.matchId).toBe(matchedSecond.matchId);
    expect(matchedFirst.seed).toBe(matchedSecond.seed);

    // 冪等: 何度joinしても同じ結果を返す(二重に組み直さない)。
    await expect(stub.join(second)).resolves.toEqual(matchedSecond);
    await expect(stub.join(first)).resolves.toEqual(matchedFirst);
  });

  it('自分自身とは組まれない(同一accountIdの複数joinは待機のまま)', async () => {
    const stub = queue('no-self-pair');
    const solo = principal();
    const first = await stub.join(solo);
    expect(first.state).toBe('waiting');
    const second = await stub.join(solo);
    expect(second.state).toBe('waiting');
    if (second.state !== 'waiting' || first.state !== 'waiting') throw new Error('Expected waiting');
    // 同じaccountIdの再joinはqueuedAtEpochMsを保つ(公平さを保つ)。
    expect(second.waitingSinceEpochMs).toBe(first.waitingSinceEpochMs);
  });

  it('joinは呼ぶたびにその時点の待機者と即座に組もうとするため、待機者は常に高々1人になる', async () => {
    const stub = queue('sequential-pairing');
    const first = principal();
    const second = principal();
    const third = principal();
    const fourth = principal();

    // firstは相手がいないので待機。
    const firstJoin = await stub.join(first);
    expect(firstJoin.state).toBe('waiting');

    // secondが来た時点でfirstと即座に組まれる（3人以上が同時に待つことはない）。
    const secondJoin = await stub.join(second);
    if (secondJoin.state !== 'matched') throw new Error('Expected matched');

    // thirdは相手がいなくなっているので待機に戻る。
    const thirdJoin = await stub.join(third);
    expect(thirdJoin.state).toBe('waiting');

    // fourthがthirdと組まれ、first/secondの組とは別のmatchIdになる。
    const fourthJoin = await stub.join(fourth);
    if (fourthJoin.state !== 'matched') throw new Error('Expected matched');
    expect(fourthJoin.matchId).not.toBe(secondJoin.matchId);

    const thirdPoll = await stub.join(third);
    expect(thirdPoll).toEqual({
      state: 'matched',
      matchId: fourthJoin.matchId,
      seed: fourthJoin.seed,
      seat: 'first',
    });
  });

  it('cancelは待機中だけ解除でき、既に組まれた相手はキャンセルできない', async () => {
    const stub = queue('cancel-flow');
    const alone = principal();
    await expect(stub.cancel(alone)).resolves.toEqual({ state: 'not_waiting' });

    await stub.join(alone);
    await expect(stub.cancel(alone)).resolves.toEqual({ state: 'cancelled' });
    // 解除後は待機列から消えているので、再cancelはnot_waiting。
    await expect(stub.cancel(alone)).resolves.toEqual({ state: 'not_waiting' });

    const first = principal();
    const second = principal();
    await stub.join(first);
    await stub.join(second);
    // 組まれた後のcancelは対象外(not_waiting)。組み合わせ自体は崩れない。
    await expect(stub.cancel(first)).resolves.toEqual({ state: 'not_waiting' });
    const stillMatched = await stub.join(first);
    expect(stillMatched.state).toBe('matched');
  });

  it('statusは自分以外の有効な待機者がいなければnone、いればavailableを返す', async () => {
    const emptyStub = queue('status-empty');
    await expect(emptyStub.status(principal())).resolves.toEqual({ presence: 'none' });

    const soloStub = queue('status-solo');
    const alone = principal();
    await soloStub.join(alone);
    // 自分しか並んでいなければ引き続きnone(自分自身とは組まれないため)。
    await expect(soloStub.status(alone)).resolves.toEqual({ presence: 'none' });
    // 別のaccountIdから見れば、待機中のaloneが「相手」として見える。
    await expect(soloStub.status(principal())).resolves.toEqual({ presence: 'available' });
  });

  it('statusは組まれた後(matches)の相手をwaitingとしてカウントしない', async () => {
    const stub = queue('status-after-match');
    const first = principal();
    const second = principal();
    await stub.join(first);
    await stub.join(second);
    const third = principal();
    await expect(stub.status(third)).resolves.toEqual({ presence: 'none' });
  });

  it('statusは5秒程度キャッシュし、その間の新規待機者を即座には反映しない', async () => {
    const stub = queue('status-cache');
    const viewer = principal();
    await expect(stub.status(viewer)).resolves.toEqual({ presence: 'none' });

    const newcomer = principal();
    await stub.join(newcomer);
    // キャッシュ有効期間内は直前の計算結果(none)を返す。
    await expect(stub.status(viewer)).resolves.toEqual({ presence: 'none' });

    await runInDurableObject(stub, async (instance) => {
      (instance as unknown as { statusCache: { computedAtEpochMs: number } | null }).statusCache = null;
    });
    await expect(stub.status(viewer)).resolves.toEqual({ presence: 'available' });
  });

  it('TTLを過ぎた待機者は次のjoinで棚卸しされ、組み合わせ対象から外れる', async () => {
    const stub = queue('stale-waiting');
    const stale = principal();
    await stub.join(stale);

    await runInDurableObject(stub, async (_instance, state) => {
      const stored = await state.storage.get('quick-match-queue-v1');
      const typed = stored as { waiting: Array<Record<string, unknown>>; matches: Record<string, unknown> };
      await state.storage.put('quick-match-queue-v1', {
        ...typed,
        waiting: typed.waiting.map((entry) => ({ ...entry, queuedAtEpochMs: Date.now() - 60_000 })),
      });
    });

    const fresh = principal();
    const result = await stub.join(fresh);
    // staleな待機者は既に棚卸し済みのため、freshは新規に待機列へ入るだけ。
    expect(result.state).toBe('waiting');
  });
});

describe('OLG-405 同一ペア回避', () => {
  it('直前の相手以外に待機者がいれば、そちらを優先して組む', async () => {
    const stub = queue('avoid-prefer-fresh');
    const self = principal();
    const recentOpponent = principal();
    const fresh = principal();
    const now = Date.now();

    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('quick-match-queue-v1', {
        waiting: [
          {
            accountId: recentOpponent.accountId,
            sessionId: recentOpponent.sessionId,
            sessionVersion: 1,
            queuedAtEpochMs: now,
          },
          { accountId: fresh.accountId, sessionId: fresh.sessionId, sessionVersion: 1, queuedAtEpochMs: now },
        ],
        matches: {},
        recentOpponents: {
          [self.accountId]: { opponentAccountId: recentOpponent.accountId, matchedAtEpochMs: now },
        },
      });
    });

    const result = await stub.join(self);
    if (result.state !== 'matched') throw new Error('Expected matched');

    // freshと組まれ、直前の相手(recentOpponent)は避けられて待機列に残る。
    const remainingWaiting = await runInDurableObject(stub, async (_instance, state) => {
      const stored = (await state.storage.get('quick-match-queue-v1')) as {
        waiting: Array<{ accountId: string }>;
      };
      return stored.waiting.map((entry) => entry.accountId);
    });
    expect(remainingWaiting).toEqual([recentOpponent.accountId]);

    const freshPoll = await stub.join(fresh);
    if (freshPoll.state !== 'matched') throw new Error('Expected matched');
    expect(freshPoll.matchId).toBe(result.matchId);
  });

  it('直前の相手しか居ない間は猶予中は待機に回り、猶予を過ぎたら低人口でも組んで遊べるようにする', async () => {
    const stub = queue('avoid-grace-fallback');
    const self = principal();
    const recentOpponent = principal();
    const now = Date.now();

    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('quick-match-queue-v1', {
        waiting: [
          {
            accountId: recentOpponent.accountId,
            sessionId: recentOpponent.sessionId,
            sessionVersion: 1,
            queuedAtEpochMs: now,
          },
        ],
        matches: {},
        recentOpponents: {
          [self.accountId]: { opponentAccountId: recentOpponent.accountId, matchedAtEpochMs: now },
        },
      });
    });

    // 直前の相手しかいないので、猶予中はまだ組まずに待機へ回る。
    const firstAttempt = await stub.join(self);
    expect(firstAttempt.state).toBe('waiting');

    // selfのqueuedAtEpochMsを巻き戻し、猶予(QUEUE_RECENT_OPPONENT_GRACE_MS)切れをシミュレートする。
    await runInDurableObject(stub, async (_instance, state) => {
      const stored = (await state.storage.get('quick-match-queue-v1')) as {
        waiting: Array<Record<string, unknown>>;
      };
      await state.storage.put('quick-match-queue-v1', {
        ...stored,
        waiting: stored.waiting.map((entry) =>
          entry.accountId === self.accountId
            ? { ...entry, queuedAtEpochMs: Date.now() - 8_000 }
            : entry,
        ),
      });
    });

    // 猶予を過ぎたので、低人口で遊べなくならないよう直前の相手でも組む。
    const secondAttempt = await stub.join(self);
    if (secondAttempt.state !== 'matched') throw new Error('Expected matched');
  });

  it('同じペアが猶予中に揃って再度並ぶと、強制再戦させず両方が待機に残る', async () => {
    const stub = queue('avoid-both-wait');
    const a = principal();
    const b = principal();

    const aFirst = await stub.join(a);
    expect(aFirst.state).toBe('waiting');
    const bMatched = await stub.join(b);
    if (bMatched.state !== 'matched') throw new Error('Expected matched');

    // matches[]記録を消費済み(対戦開始後、再度queueできる状態)としてシミュレートする。
    // recentOpponentsはそのまま残す(直前の相手として覚えている)。
    await runInDurableObject(stub, async (_instance, state) => {
      const stored = (await state.storage.get('quick-match-queue-v1')) as Record<string, unknown>;
      await state.storage.put('quick-match-queue-v1', { ...stored, matches: {} });
    });

    // 直後にAが再度並ぶ。相手がいないのでただ待機。
    const aAgain = await stub.join(a);
    expect(aAgain.state).toBe('waiting');

    // Bも直後に再度並ぶ。Aは直前の相手なので、猶予中は組まずに両方待機に残る。
    const bAgain = await stub.join(b);
    expect(bAgain.state).toBe('waiting');
  });
});
