import { DurableObject } from 'cloudflare:workers';
import {
  ROOM_CODE_ALPHABET,
  ROOM_CODE_PATTERN,
  ROOM_MAX_SPECTATORS,
  SPECTATOR_TOKEN_LENGTH,
  SPECTATOR_TOKEN_PATTERN,
} from '@bravers/protocol';
import type { DeckList } from '../battle/engineBattleAdapter';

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
 * HTTPコントローラ（呼び出し側）の責務にする。このDO自体はMATCH_DOへ依存しない。
 *
 * seat識別はaccountId単位。sessionId/sessionVersionはreload/複数タブでも同じseatを
 * 制御し続けられるよう、interactionのたびに最新値へ更新する。session単位の厳密な
 * invalidation floor検査はMatchDO/SessionCoordinatorDOの既存の仕組み（OLG-113/OLG-121）が
 * 試合開始後に担うため、room段階では持ち込まない。
 *
 * OLG-301: markReadyはclientから自seat分のdeckも受け取り、両者揃った回だけでなく以後の
 * 呼び出しでも冪等に`battleStart`材料（両principal/seed/decks）を返す。呼び出し側の
 * HTTPコントローラがこれをそのまま`MatchDO.startPvpBattle`へ渡す（startPvpBattle自体が
 * 冪等なので、二重に呼ばれても安全）。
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
  /** OLG-305: hostが観戦者向け招待リンクを発行した後だけ非null。一度発行したら固定(再発行なし)。 */
  spectatorToken: string | null;
  /** OLG-305: 参加済みaccountIdの一覧。ROOM_MAX_SPECTATORSで頭打ち、host/guestは含まれない。 */
  spectators: string[];
  /** OLG-301: markReadyのたびに自seat分だけ更新される。両方揃うのはbothReadyと同時。 */
  hostDeck: DeckList | null;
  guestDeck: DeckList | null;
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
 * OLG-301: markReadyだけの拡張入力。呼び出し元(client)は自分の座席のdeckだけを渡す
 * （他seatのdeckを代理送信することはできない）。両者ReadyでmatchIdを予約する回だけでなく、
 * 毎回のReady呼び出しでdeckを最新化する（reload/複数タブでも同じdeckで再送できる）。
 */
export interface RoomReadyActionInput extends RoomActionInput {
  deck: DeckList;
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

/**
 * OLG-301: room.state==='starting'になった以後のupdatedにだけ非nullで乗る、MatchDO起動用の
 * server内部専用材料。clientへは(roomBody経由で)絶対に返さない — 呼び出し元(HTTPコントローラ)が
 * `MatchDO.startPvpBattle`へそのまま渡す。毎回のReady呼び出しで冪等に埋まる
 * （startPvpBattle自体が冪等なので、二重に呼ばれても安全）。
 *
 * decksはtupleではなくplayer1/player2の名前付きにする — `RoomCoordinatorPort`はEnvの
 * `DurableObjectNamespace<RoomCoordinatorDO>`(RPC)経由でも使われ、RPC側の型はtupleを
 * 固定長配列として保持できず`DeckList[]`へ広がってしまうため、tupleを型に含めると
 * その広がった型とこのinterfaceが構造的に不一致になり呼び出し側でコンパイルが通らない。
 */
export interface RoomBattleStartMaterial {
  player1: RoomPrincipal;
  player2: RoomPrincipal;
  seed: number;
  decks: { player1: DeckList; player2: DeckList };
}

export type RoomReadyResult =
  | {
      state: 'updated';
      seat: RoomSeatId;
      room: RoomDescriptor;
      seed: number | null;
      battleStart: RoomBattleStartMaterial | null;
    }
  | { state: 'not_member' }
  | { state: 'not_found' };

export type RoomReadResult =
  | { state: 'found'; seat: RoomSeatId; room: RoomDescriptor; seed: number | null }
  | { state: 'not_member' }
  | { state: 'not_found' };

/** OLG-305: 観戦者へ渡すのはstate/matchIdのみ。hostReady/guestReadyは対戦者専用情報として渡さない。 */
export interface RoomSpectateDescriptor {
  state: RoomDescriptor['state'];
  matchId: string | null;
}

export interface RoomSpectateActionInput {
  code: string;
  spectatorToken: string;
  accountId: string;
  sessionId: string;
  sessionVersion: number;
}

export type RoomSpectatorInviteResult =
  | { state: 'issued'; spectatorToken: string }
  | { state: 'not_found' }
  | { state: 'not_host' };

export type RoomSpectateJoinResult =
  | { state: 'joined'; spectatorCount: number; room: RoomSpectateDescriptor }
  | { state: 'invalid_token' }
  | { state: 'is_participant' }
  | { state: 'full' }
  | { state: 'not_found' };

/** OLG-305 残り: joinAsSpectator済みかのread-only確認。参加者台帳は変更しない。 */
export type RoomSpectateAccessResult =
  | { state: 'ok'; room: RoomSpectateDescriptor }
  | { state: 'invalid_token' }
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

/** 軽い構造検査だけをここで行う。合法性判定はEngineBattleAdapter.createPvp(MatchDO側)へ委ねる。 */
function isDeckListCandidate(value: unknown): value is DeckList {
  return (
    plainExactObject(value, ['characterIds', 'cardIds']) &&
    Array.isArray(value.characterIds) &&
    value.characterIds.every((id) => typeof id === 'string') &&
    Array.isArray(value.cardIds) &&
    value.cardIds.every((id) => typeof id === 'string')
  );
}

function validateReadyActionInput(input: RoomReadyActionInput): void {
  if (
    !plainExactObject(input, ['code', 'accountId', 'sessionId', 'sessionVersion', 'deck']) ||
    typeof input.code !== 'string' ||
    !ROOM_CODE_PATTERN.test(input.code) ||
    typeof input.accountId !== 'string' ||
    !UUID_PATTERN.test(input.accountId) ||
    typeof input.sessionId !== 'string' ||
    !UUID_PATTERN.test(input.sessionId) ||
    !positiveInteger(input.sessionVersion) ||
    !isDeckListCandidate(input.deck)
  ) {
    throw new TypeError('ROOM_READY_ACTION_INPUT_INVALID');
  }
}

function validateIdentity(objectName: string | undefined, code: string): void {
  if (!ROOM_CODE_PATTERN.test(code) || objectName !== code) {
    throw new TypeError('ROOM_COORDINATOR_IDENTITY_INVALID');
  }
}

function validateSpectateActionInput(input: RoomSpectateActionInput): void {
  if (
    !plainExactObject(input, ['code', 'spectatorToken', 'accountId', 'sessionId', 'sessionVersion']) ||
    typeof input.code !== 'string' ||
    !ROOM_CODE_PATTERN.test(input.code) ||
    typeof input.spectatorToken !== 'string' ||
    !SPECTATOR_TOKEN_PATTERN.test(input.spectatorToken) ||
    typeof input.accountId !== 'string' ||
    !UUID_PATTERN.test(input.accountId) ||
    typeof input.sessionId !== 'string' ||
    !UUID_PATTERN.test(input.sessionId) ||
    !positiveInteger(input.sessionVersion)
  ) {
    throw new TypeError('ROOM_SPECTATE_INPUT_INVALID');
  }
}

function randomUint32(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0]!;
}

function randomSpectatorToken(): string {
  let token = '';
  for (let index = 0; index < SPECTATOR_TOKEN_LENGTH; index += 1) {
    token += ROOM_CODE_ALPHABET[randomUint32() % ROOM_CODE_ALPHABET.length];
  }
  return token;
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
        spectatorToken: null,
        spectators: [],
        hostDeck: null,
        guestDeck: null,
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

  /**
   * 自seatをReadyにする。両者揃った時点でmatchId/seedを一度だけ予約する。OLG-301: 呼び出し元
   * が自seatのdeckも渡す（他seatの代理送信は不可）。room.state==='starting'になった以後は
   * 呼び出しのたびに`battleStart`が冪等に埋まる — HTTPコントローラがこれをそのまま
   * `MatchDO.startPvpBattle`へ渡す（このDO自体はMATCH_DOへ依存しない、設計コメント参照）。
   */
  async markReady(input: RoomReadyActionInput): Promise<RoomReadyResult> {
    validateReadyActionInput(input);
    validateIdentity(this.ctx.id.name, input.code);
    return this.ctx.storage.transaction(async (transaction) => {
      const now = Date.now();
      const existing = await transaction.get<StoredRoom>(ROOM_STATE_KEY);
      if (!existing || roomExpired(existing, now)) return { state: 'not_found' } as const;
      const seat = seatOf(existing, input.accountId);
      if (seat === null) return { state: 'not_member' } as const;

      const withRefreshedPrincipal: StoredRoom =
        seat === 'host'
          ? { ...existing, host: principalFrom(input), hostReady: true, hostDeck: input.deck }
          : { ...existing, guest: principalFrom(input), guestReady: true, guestDeck: input.deck };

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
      const battleStart: RoomBattleStartMaterial | null =
        next.matchId !== null && next.guest !== null && next.hostDeck !== null && next.guestDeck !== null
          ? {
              player1: next.host,
              player2: next.guest,
              seed: next.seed!,
              decks: { player1: next.hostDeck, player2: next.guestDeck },
            }
          : null;
      return { state: 'updated', seat, room: describeRoom(next), seed: next.seed, battleStart } as const;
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

  /**
   * OLG-305: hostだけが観戦用招待tokenを発行できる。一度発行したtokenは固定（再発行しない）。
   * これはroom自体（player-2用）のcodeとは別の値で、tokenを知らない人はspectateできない。
   */
  async issueSpectatorInvite(input: RoomActionInput): Promise<RoomSpectatorInviteResult> {
    validateActionInput(input);
    validateIdentity(this.ctx.id.name, input.code);
    return this.ctx.storage.transaction(async (transaction) => {
      const now = Date.now();
      const existing = await transaction.get<StoredRoom>(ROOM_STATE_KEY);
      if (!existing || roomExpired(existing, now)) return { state: 'not_found' } as const;
      if (existing.host.accountId !== input.accountId) return { state: 'not_host' } as const;
      if (existing.spectatorToken !== null) {
        return { state: 'issued', spectatorToken: existing.spectatorToken } as const;
      }
      const spectatorToken = randomSpectatorToken();
      await transaction.put(ROOM_STATE_KEY, { ...existing, spectatorToken });
      return { state: 'issued', spectatorToken } as const;
    });
  }

  /**
   * OLG-305: 招待tokenを持つ人だけがread-onlyで観戦参加できる。host/guestの本人は対象外
   * （既にplayer projectionで見えているため観戦者枠を消費させない）。設計§4.6のMVP上限
   * （1試合20人）をROOM_MAX_SPECTATORSで機械的に強制する。実際のprojection配信（MatchDO側）
   * はここでは行わず、参加者台帳の登録までがこのDOの責務。
   */
  async joinAsSpectator(input: RoomSpectateActionInput): Promise<RoomSpectateJoinResult> {
    validateSpectateActionInput(input);
    validateIdentity(this.ctx.id.name, input.code);
    return this.ctx.storage.transaction(async (transaction) => {
      const now = Date.now();
      const existing = await transaction.get<StoredRoom>(ROOM_STATE_KEY);
      if (!existing || roomExpired(existing, now)) return { state: 'not_found' } as const;
      if (existing.spectatorToken === null || existing.spectatorToken !== input.spectatorToken) {
        return { state: 'invalid_token' } as const;
      }
      if (seatOf(existing, input.accountId) !== null) return { state: 'is_participant' } as const;

      const alreadyJoined = existing.spectators.includes(input.accountId);
      if (!alreadyJoined && existing.spectators.length >= ROOM_MAX_SPECTATORS) {
        return { state: 'full' } as const;
      }
      const spectators = alreadyJoined
        ? existing.spectators
        : [...existing.spectators, input.accountId];
      if (!alreadyJoined) {
        await transaction.put(ROOM_STATE_KEY, { ...existing, spectators });
      }
      const described = describeRoom(existing);
      return {
        state: 'joined',
        spectatorCount: spectators.length,
        room: { state: described.state, matchId: described.matchId },
      } as const;
    });
  }

  /**
   * OLG-305 残り: MatchDO側projection配信の呼び出し前に、既にjoinAsSpectatorで参加済みの
   * spectatorであることをread-onlyで確認する（joinAsSpectatorと違い参加者台帳を変更しない
   * ため、pollingのたびに呼んでも安全）。参加していない/tokenが違う場合はmatchIdを一切
   * 明かさずfail closedする。
   */
  async checkSpectatorAccess(input: RoomSpectateActionInput): Promise<RoomSpectateAccessResult> {
    validateSpectateActionInput(input);
    validateIdentity(this.ctx.id.name, input.code);
    return this.ctx.storage.transaction(async (transaction) => {
      const now = Date.now();
      const existing = await transaction.get<StoredRoom>(ROOM_STATE_KEY);
      if (!existing || roomExpired(existing, now)) return { state: 'not_found' } as const;
      if (existing.spectatorToken === null || existing.spectatorToken !== input.spectatorToken) {
        return { state: 'invalid_token' } as const;
      }
      if (!existing.spectators.includes(input.accountId)) return { state: 'not_member' } as const;
      const described = describeRoom(existing);
      return {
        state: 'ok',
        room: { state: described.state, matchId: described.matchId },
      } as const;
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
  markReady(input: RoomReadyActionInput): Promise<RoomReadyResult>;
  readRoom(input: RoomActionInput): Promise<RoomReadResult>;
  issueSpectatorInvite(input: RoomActionInput): Promise<RoomSpectatorInviteResult>;
  joinAsSpectator(input: RoomSpectateActionInput): Promise<RoomSpectateJoinResult>;
  checkSpectatorAccess(input: RoomSpectateActionInput): Promise<RoomSpectateAccessResult>;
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
