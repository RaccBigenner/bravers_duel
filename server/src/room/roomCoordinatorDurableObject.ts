import { DurableObject } from 'cloudflare:workers';
import { ROOM_CODE_PATTERN } from '@bravers/protocol';

/**
 * OLG-300: 招待ルーム（G3 PvP）の正本。
 *
 * 設計: docs/G3_IMPLEMENTATION_PLAN_2026-08-07.md Step A、
 * 正本: docs/ONLINE_IMPLEMENTATION_BACKLOG.md 7章（P3: OLG-300）。
 *
 * このDOは**room code単位**でスコープされる（`ctx.id.name === code`）。roomのcodeが
 * そのままDOのaddressing keyになるため、SessionCoordinatorDOのreserveNpcMatchと違い、
 * matchIdのような呼び出し後生成のopaque keyを別途持つ必要が無い。
 *
 * 扱うのはroom自体の状態遷移（作成・join・ready・matchId/seed予約）だけで、
 * 対戦本体（MatchDOのPvP core化、OLG-301）はここでは行わない。両者Readyが揃った時点で
 * matchId/seedを予約するところまでを担当し、実際にMatchDOへ試合開始を投げるのは
 * HTTPコントローラ（呼び出し側）の責務にする。
 *
 * seat識別はaccountId単位。sessionId/sessionVersionはreload/複数タブでも同じseatを
 * 制御し続けられるよう、interactionのたびに最新値へ更新する。session単位の厳密な
 * invalidation floor検査はMatchDO/SessionCoordinatorDOの既存の仕組み（OLG-113/OLG-121）が
 * 試合開始後に担うため、room段階では持ち込まない。
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ROOM_STATE_KEY = 'room-state-v1';

/** guestが来ない・両者揃ってもReadyしないまま放置されたroomを解放するまでの猶予。 */
export const ROOM_TTL_MS = 15 * 60 * 1_000;

export interface RoomPrincipal {
  accountId: string;
  sessionId: string;
  sessionVersion: number;
}

interface StoredRoom {
  host: RoomPrincipal;
  guest: RoomPrincipal | null;
  hostReady: boolean;
  guestReady: boolean;
  matchId: string | null;
  seed: number | null;
  createdAtEpochMs: number;
  expiresAtEpochMs: number;
}

export type RoomSeatId = 'host' | 'guest';

export interface RoomDescriptor {
  state: 'waiting_for_guest' | 'waiting_for_ready' | 'starting';
  hostReady: boolean;
  guestReady: boolean;
  matchId: string | null;
}

export interface RoomActionInput {
  code: string;
  accountId: string;
  sessionId: string;
  sessionVersion: number;
}

/**
 * seedはroom.state==='starting'の時だけnon-null。MatchDOのPvP core化（OLG-301）が
 * `startPvpBattle`へ渡すためのserver内部値で、clientへは返さない
 * （protocolの`RoomDescriptor`にはmatchIdだけを載せ、seedを含めない）。
 */
export type RoomCreateResult =
  | { state: 'created'; created: boolean; room: RoomDescriptor; seed: number | null }
  | { state: 'collision' };

export type RoomJoinResult =
  | { state: 'joined'; created: boolean; room: RoomDescriptor; seed: number | null }
  | { state: 'self_join' }
  | { state: 'full' }
  | { state: 'not_found' };

export type RoomReadyResult =
  | { state: 'updated'; seat: RoomSeatId; room: RoomDescriptor; seed: number | null }
  | { state: 'not_member' }
  | { state: 'not_found' };

export type RoomReadResult =
  | { state: 'found'; seat: RoomSeatId; room: RoomDescriptor; seed: number | null }
  | { state: 'not_member' }
  | { state: 'not_found' };

function positiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 1;
}

function plainExactObject(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function validateActionInput(input: RoomActionInput): void {
  if (
    !plainExactObject(input, ['code', 'accountId', 'sessionId', 'sessionVersion']) ||
    typeof input.code !== 'string' ||
    !ROOM_CODE_PATTERN.test(input.code) ||
    typeof input.accountId !== 'string' ||
    !UUID_PATTERN.test(input.accountId) ||
    typeof input.sessionId !== 'string' ||
    !UUID_PATTERN.test(input.sessionId) ||
    !positiveInteger(input.sessionVersion)
  ) {
    throw new TypeError('ROOM_ACTION_INPUT_INVALID');
  }
}

function validateIdentity(objectName: string | undefined, code: string): void {
  if (!ROOM_CODE_PATTERN.test(code) || objectName !== code) {
    throw new TypeError('ROOM_COORDINATOR_IDENTITY_INVALID');
  }
}

function randomUint32(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0]!;
}

function roomExpired(stored: StoredRoom, nowEpochMs: number): boolean {
  return stored.matchId === null && nowEpochMs >= stored.expiresAtEpochMs;
}

function principalFrom(input: RoomActionInput): RoomPrincipal {
  return {
    accountId: input.accountId,
    sessionId: input.sessionId,
    sessionVersion: input.sessionVersion,
  };
}

function describeRoom(stored: StoredRoom): RoomDescriptor {
  const state: RoomDescriptor['state'] =
    stored.matchId !== null
      ? 'starting'
      : stored.guest === null
        ? 'waiting_for_guest'
        : 'waiting_for_ready';
  return {
    state,
    hostReady: stored.hostReady,
    guestReady: stored.guestReady,
    matchId: stored.matchId,
  };
}

function seatOf(stored: StoredRoom, accountId: string): RoomSeatId | null {
  if (stored.host.accountId === accountId) return 'host';
  if (stored.guest?.accountId === accountId) return 'guest';
  return null;
}

export class RoomCoordinatorDO extends DurableObject<Env> {
  /** 新規room作成。既に同じcodeで別hostのroomが有効なら'collision'（呼び出し側はcodeを引き直す）。 */
  async createRoom(input: RoomActionInput): Promise<RoomCreateResult> {
    validateActionInput(input);
    validateIdentity(this.ctx.id.name, input.code);
    return this.ctx.storage.transaction(async (transaction) => {
      const now = Date.now();
      const existing = await transaction.get<StoredRoom>(ROOM_STATE_KEY);
      if (existing && !roomExpired(existing, now)) {
        if (existing.host.accountId === input.accountId) {
          // 同じhostからの再送。session churnに追従しつつ現状を返す（新規作成しない）。
          const refreshed: StoredRoom = { ...existing, host: principalFrom(input) };
          await transaction.put(ROOM_STATE_KEY, refreshed);
          return { state: 'created', created: false, room: describeRoom(refreshed), seed: refreshed.seed } as const;
        }
        return { state: 'collision' } as const;
      }

      const next: StoredRoom = {
        host: principalFrom(input),
        guest: null,
        hostReady: false,
        guestReady: false,
        matchId: null,
        seed: null,
        createdAtEpochMs: now,
        expiresAtEpochMs: now + ROOM_TTL_MS,
      };
      await transaction.put(ROOM_STATE_KEY, next);
      return { state: 'created', created: true, room: describeRoom(next), seed: next.seed } as const;
    });
  }

  /** 招待コードを持つ2人目のjoin。hostの自己join・満室・不在/期限切れを拒否する。 */
  async joinRoom(input: RoomActionInput): Promise<RoomJoinResult> {
    validateActionInput(input);
    validateIdentity(this.ctx.id.name, input.code);
    return this.ctx.storage.transaction(async (transaction) => {
      const now = Date.now();
      const existing = await transaction.get<StoredRoom>(ROOM_STATE_KEY);
      if (!existing || roomExpired(existing, now)) return { state: 'not_found' } as const;
      if (existing.host.accountId === input.accountId) return { state: 'self_join' } as const;

      if (existing.guest === null) {
        const next: StoredRoom = { ...existing, guest: principalFrom(input) };
        await transaction.put(ROOM_STATE_KEY, next);
        return { state: 'joined', created: true, room: describeRoom(next), seed: next.seed } as const;
      }
      if (existing.guest.accountId === input.accountId) {
        // 同じguestからの再送・reload。session churnに追従して現状を返す。
        const refreshed: StoredRoom = { ...existing, guest: principalFrom(input) };
        await transaction.put(ROOM_STATE_KEY, refreshed);
        return { state: 'joined', created: false, room: describeRoom(refreshed), seed: refreshed.seed } as const;
      }
      return { state: 'full' } as const;
    });
  }

  /** 自seatをReadyにする。両者揃った時点でmatchId/seedを一度だけ予約する。 */
  async markReady(input: RoomActionInput): Promise<RoomReadyResult> {
    validateActionInput(input);
    validateIdentity(this.ctx.id.name, input.code);
    return this.ctx.storage.transaction(async (transaction) => {
      const now = Date.now();
      const existing = await transaction.get<StoredRoom>(ROOM_STATE_KEY);
      if (!existing || roomExpired(existing, now)) return { state: 'not_found' } as const;
      const seat = seatOf(existing, input.accountId);
      if (seat === null) return { state: 'not_member' } as const;

      const withRefreshedPrincipal: StoredRoom =
        seat === 'host'
          ? { ...existing, host: principalFrom(input), hostReady: true }
          : { ...existing, guest: principalFrom(input), guestReady: true };

      const bothReady =
        withRefreshedPrincipal.hostReady &&
        withRefreshedPrincipal.guestReady &&
        withRefreshedPrincipal.guest !== null;
      const next: StoredRoom =
        bothReady && withRefreshedPrincipal.matchId === null
          ? {
              ...withRefreshedPrincipal,
              matchId: `pvp-${crypto.randomUUID()}`,
              seed: randomUint32(),
            }
          : withRefreshedPrincipal;

      await transaction.put(ROOM_STATE_KEY, next);
      return { state: 'updated', seat, room: describeRoom(next), seed: next.seed } as const;
    });
  }

  /** member専用のread-only状態取得。非memberへはroomの存在自体を明かさない。 */
  async readRoom(input: RoomActionInput): Promise<RoomReadResult> {
    validateActionInput(input);
    validateIdentity(this.ctx.id.name, input.code);
    return this.ctx.storage.transaction(async (transaction) => {
      const now = Date.now();
      const existing = await transaction.get<StoredRoom>(ROOM_STATE_KEY);
      if (!existing || roomExpired(existing, now)) return { state: 'not_found' } as const;
      const seat = seatOf(existing, input.accountId);
      if (seat === null) return { state: 'not_member' } as const;
      return { state: 'found', seat, room: describeRoom(existing), seed: existing.seed } as const;
    });
  }
}

export interface RoomCoordinatorNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): RoomCoordinatorPort;
}

export interface RoomCoordinatorPort {
  createRoom(input: RoomActionInput): Promise<RoomCreateResult>;
  joinRoom(input: RoomActionInput): Promise<RoomJoinResult>;
  markReady(input: RoomActionInput): Promise<RoomReadyResult>;
  readRoom(input: RoomActionInput): Promise<RoomReadResult>;
}

export interface RoomCoordinatorBindings {
  ROOM_COORDINATOR_DO?: RoomCoordinatorNamespace;
}

export function roomCoordinatorStub(
  bindings: RoomCoordinatorBindings,
  code: string,
): RoomCoordinatorPort {
  if (!ROOM_CODE_PATTERN.test(code) || !bindings.ROOM_COORDINATOR_DO) {
    throw new Error('ROOM_COORDINATOR_UNAVAILABLE');
  }
  const namespace = bindings.ROOM_COORDINATOR_DO;
  return namespace.get(namespace.idFromName(code));
}
