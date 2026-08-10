import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH } from '@bravers/protocol';
import { type RoomCoordinatorDO } from '../src/room/roomCoordinatorDurableObject';

type RoomStub = DurableObjectStub<RoomCoordinatorDO>;
let codeCounter = 0;

/** ROOM_CODE_ALPHABETから決定論的に6文字を生成する。test間でcodeが衝突しないようcounterを進める。 */
function nextCode(): string {
  codeCounter += 1;
  let n = codeCounter;
  let code = '';
  for (let index = 0; index < ROOM_CODE_LENGTH; index += 1) {
    code = ROOM_CODE_ALPHABET[n % ROOM_CODE_ALPHABET.length] + code;
    n = Math.floor(n / ROOM_CODE_ALPHABET.length);
  }
  return code;
}

function room(code: string): RoomStub {
  return env.ROOM_COORDINATOR_DO.get(env.ROOM_COORDINATOR_DO.idFromName(code));
}

function principal(
  accountId = crypto.randomUUID(),
  sessionId = crypto.randomUUID(),
  sessionVersion = 1,
) {
  return { accountId, sessionId, sessionVersion };
}

describe('OLG-300 RoomCoordinatorDO', () => {
  it('named identityとexact input schemaをfail closedに検証する', async () => {
    const boundCode = nextCode();
    const otherCode = nextCode();
    const stub = room(boundCode);

    const messages = await runInDurableObject(stub, async (instance) => {
      const outcomes: string[] = [];
      for (const input of [
        { code: otherCode, ...principal() },
        { code: boundCode, accountId: 'not-a-uuid', sessionId: crypto.randomUUID(), sessionVersion: 1 },
        { code: boundCode, ...principal(), sessionVersion: 0 },
        { code: boundCode, ...principal(), extra: true },
      ]) {
        try {
          await (instance as RoomCoordinatorDO).createRoom(input as never);
          outcomes.push('accepted');
        } catch (error) {
          outcomes.push(error instanceof Error ? error.message : 'unknown');
        }
      }
      return outcomes;
    });
    expect(messages).toEqual([
      'ROOM_COORDINATOR_IDENTITY_INVALID',
      'ROOM_ACTION_INPUT_INVALID',
      'ROOM_ACTION_INPUT_INVALID',
      'ROOM_ACTION_INPUT_INVALID',
    ]);
  });

  it('作成→join→両者readyでmatchId/seedを一度だけ予約し、以後は冪等', async () => {
    const code = nextCode();
    const stub = room(code);
    const host = principal();
    const guest = principal();

    const created = await stub.createRoom({ code, ...host });
    if (created.state !== 'created') throw new Error('Expected created');
    expect(created).toEqual({
      state: 'created',
      created: true,
      room: { state: 'waiting_for_guest', hostReady: false, guestReady: false, matchId: null },
      seed: null,
    });

    // 冪等: 同じhostからの再送は新規roomを作らない
    await expect(stub.createRoom({ code, ...host })).resolves.toEqual({
      state: 'created',
      created: false,
      room: created.room,
      seed: null,
    });

    // hostは自分のroomへguestとしてjoinできない
    await expect(stub.joinRoom({ code, ...host })).resolves.toEqual({ state: 'self_join' });

    const joined = await stub.joinRoom({ code, ...guest });
    if (joined.state !== 'joined') throw new Error('Expected joined');
    expect(joined).toEqual({
      state: 'joined',
      created: true,
      room: { state: 'waiting_for_ready', hostReady: false, guestReady: false, matchId: null },
      seed: null,
    });

    // 冪等: 同じguestの再送・reload
    await expect(stub.joinRoom({ code, ...guest })).resolves.toEqual({
      state: 'joined',
      created: false,
      room: joined.room,
      seed: null,
    });

    // 満室: 3人目は入れない
    const stranger = principal();
    await expect(stub.joinRoom({ code, ...stranger })).resolves.toEqual({ state: 'full' });

    // 非member: readyできない
    await expect(stub.markReady({ code, ...stranger })).resolves.toEqual({ state: 'not_member' });

    const hostReady = await stub.markReady({ code, ...host });
    expect(hostReady).toEqual({
      state: 'updated',
      seat: 'host',
      room: { state: 'waiting_for_ready', hostReady: true, guestReady: false, matchId: null },
      seed: null,
    });

    const bothReady = await stub.markReady({ code, ...guest });
    if (bothReady.state !== 'updated') throw new Error('Expected updated');
    expect(bothReady.seat).toBe('guest');
    expect(bothReady.room.state).toBe('starting');
    expect(bothReady.room.hostReady).toBe(true);
    expect(bothReady.room.guestReady).toBe(true);
    expect(bothReady.room.matchId).toMatch(/^pvp-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(bothReady.seed).not.toBeNull();
    expect(Number.isSafeInteger(bothReady.seed)).toBe(true);

    // 再送してもmatchId/seedは同じまま（二重予約しない）
    const again = await stub.markReady({ code, ...host });
    if (again.state !== 'updated') throw new Error('Expected updated');
    expect(again.room.matchId).toBe(bothReady.room.matchId);
    expect(again.seed).toBe(bothReady.seed);

    // readRoomはmemberだけが状態を見られる
    await expect(stub.readRoom({ code, ...stranger })).resolves.toEqual({ state: 'not_member' });
    await expect(stub.readRoom({ code, ...guest })).resolves.toEqual({
      state: 'found',
      seat: 'guest',
      room: again.room,
      seed: again.seed,
    });
  });

  it('別hostからの同一codeは衝突として扱い、呼び出し側にcodeの引き直しを促す', async () => {
    const code = nextCode();
    const stub = room(code);
    await stub.createRoom({ code, ...principal() });
    await expect(stub.createRoom({ code, ...principal() })).resolves.toEqual({
      state: 'collision',
    });
  });

  it('存在しないroomへのjoin/ready/readはnot_foundを返す', async () => {
    const code = nextCode();
    const stub = room(code);
    const someone = principal();
    await expect(stub.joinRoom({ code, ...someone })).resolves.toEqual({ state: 'not_found' });
    await expect(stub.markReady({ code, ...someone })).resolves.toEqual({ state: 'not_found' });
    await expect(stub.readRoom({ code, ...someone })).resolves.toEqual({ state: 'not_found' });
  });

  it('TTLを過ぎたwaiting roomは期限切れとして扱い、codeを新しいhostへ明け渡す', async () => {
    const code = nextCode();
    const stub = room(code);
    const originalHost = principal();
    await stub.createRoom({ code, ...originalHost });

    await runInDurableObject(stub, async (_instance, state) => {
      const stored = await state.storage.get('room-state-v1');
      await state.storage.put('room-state-v1', {
        ...(stored as Record<string, unknown>),
        expiresAtEpochMs: Date.now() - 1,
      });
    });

    // 期限切れ後は元のhostにとってもroomは存在しない扱い
    await expect(stub.readRoom({ code, ...originalHost })).resolves.toEqual({
      state: 'not_found',
    });

    const newHost = principal();
    await expect(stub.createRoom({ code, ...newHost })).resolves.toMatchObject({
      state: 'created',
      created: true,
      room: { state: 'waiting_for_guest', hostReady: false, guestReady: false, matchId: null },
    });
    // 元のhostはもうこのroomのmemberではない
    await expect(stub.readRoom({ code, ...originalHost })).resolves.toEqual({
      state: 'not_member',
    });
  });

  it('starting状態（matchId確定後）はTTLを過ぎても期限切れにならない', async () => {
    const code = nextCode();
    const stub = room(code);
    const host = principal();
    const guest = principal();
    await stub.createRoom({ code, ...host });
    await stub.joinRoom({ code, ...guest });
    await stub.markReady({ code, ...host });
    const started = await stub.markReady({ code, ...guest });
    if (started.state !== 'updated') throw new Error('Expected updated');
    expect(started.room.state).toBe('starting');

    await runInDurableObject(stub, async (_instance, state) => {
      const stored = await state.storage.get('room-state-v1');
      await state.storage.put('room-state-v1', {
        ...(stored as Record<string, unknown>),
        expiresAtEpochMs: Date.now() - 1,
      });
    });

    const read = await stub.readRoom({ code, ...host });
    expect(read).toEqual({
      state: 'found',
      seat: 'host',
      room: started.room,
      seed: started.seed,
    });
  });
});
