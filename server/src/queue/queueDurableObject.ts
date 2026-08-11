import { DurableObject } from 'cloudflare:workers';

/**
 * OLG-402/OLG-403: クイック対戦の待ち行列（G4）。
 *
 * 設計: docs/ONLINE_IMPLEMENTATION_BACKLOG.md 8章（P4: OLG-402/OLG-403）、
 * docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 375行「待機者なし/相手が待機中」。
 * `RoomCoordinatorDO`（OLG-300）と違いroom codeで相手を選べないため、待っている人を
 * FIFOで1人ずつ引き当てる。相手が見つかった時点でroom同様にmatchId/seedを一度だけ
 * 予約し、実際の対戦開始（MatchDO.startPvpBattle）への橋渡しは別増分の責務とする
 * （OLG-300のRoomLobbyもmatchId取得までで止めており、同じ切り分けに揃える）。
 * 参加前に見せる「待機者なし/相手が待機中」の2段階表示は`status()`が担う（OLG-403）。
 *
 * **意図的に縮小した範囲（土台のみ）:**
 * - レート/Glicko-2によるマッチング（OLG-404）は無く、先着順の単純なFIFO
 * - 同一ペア連続回避（OLG-405）は無い
 * - 単一ロケール・単一formatの単一queueのみ（DuelSpaceDOと同じ`ja-JP`固定ID）
 * - 待ち時間中央値の表示（試合数が十分な時だけ出す設計）は無い
 *
 * このDOは**単一のグローバルinstance**で全待機者を扱う（DuelSpaceDOと同じ設計判断）。
 * DOは単一スレッドで処理されるため、`ctx.storage.transaction`内の照合〜pop〜書き込みは
 * 他の同時呼び出しと競合しない（2人が同時にjoinしても二重に組まれない）。
 */

const QUEUE_STATE_KEY = 'quick-match-queue-v1';

/** join heartbeatが途切れたまま放置された待機者を諦めるまでの猶予（DuelSpaceDOのTTLと同じ発想）。 */
export const QUEUE_WAITING_TTL_MS = 25_000;

/** matched後、相手のpollがまだ届いていない場合に記録を残しておく猶予。 */
export const QUEUE_MATCH_RETENTION_MS = 5 * 60 * 1_000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type QueueSeatId = 'first' | 'second';

export interface QueueActionInput {
  accountId: string;
  sessionId: string;
  sessionVersion: number;
}

interface StoredWaiting {
  accountId: string;
  sessionId: string;
  sessionVersion: number;
  queuedAtEpochMs: number;
}

interface StoredMatch {
  matchId: string;
  seed: number;
  seat: QueueSeatId;
  opponentAccountId: string;
  createdAtEpochMs: number;
}

interface StoredQueue {
  /** FIFO順（先頭が最も長く待っている人）。 */
  waiting: StoredWaiting[];
  matches: Record<string, StoredMatch>;
}

export type QueueJoinResult =
  | { state: 'waiting'; waitingSinceEpochMs: number }
  | { state: 'matched'; matchId: string; seed: number; seat: QueueSeatId };

export type QueueCancelResult = { state: 'cancelled' } | { state: 'not_waiting' };

export type QueueStatusPresence = 'none' | 'available';
export type QueueStatusResult = { presence: QueueStatusPresence };

/** OLG-403: 待機者一覧の表示用キャッシュの寿命（設計: 「表示は5秒程度キャッシュ」）。 */
export const QUEUE_STATUS_CACHE_TTL_MS = 5_000;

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

function validateActionInput(input: QueueActionInput): void {
  if (
    !plainExactObject(input, ['accountId', 'sessionId', 'sessionVersion']) ||
    typeof input.accountId !== 'string' ||
    !UUID_PATTERN.test(input.accountId) ||
    typeof input.sessionId !== 'string' ||
    !UUID_PATTERN.test(input.sessionId) ||
    !positiveInteger(input.sessionVersion)
  ) {
    throw new TypeError('QUEUE_ACTION_INPUT_INVALID');
  }
}

function randomUint32(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0]!;
}

function emptyQueue(): StoredQueue {
  return { waiting: [], matches: {} };
}

function prunedQueue(stored: StoredQueue, nowEpochMs: number): StoredQueue {
  return {
    waiting: stored.waiting.filter(
      (entry) => nowEpochMs - entry.queuedAtEpochMs <= QUEUE_WAITING_TTL_MS,
    ),
    matches: Object.fromEntries(
      Object.entries(stored.matches).filter(
        ([, match]) => nowEpochMs - match.createdAtEpochMs <= QUEUE_MATCH_RETENTION_MS,
      ),
    ),
  };
}

export class QueueDO extends DurableObject<Env> {
  /**
   * OLG-403: 表示用の「待機者なし/相手が待機中」キャッシュ。DOインスタンスは同一プロセス内で
   * 直列に処理されるため、この程度のインメモリキャッシュで競合は起きない
   * （インスタンスが破棄されれば単に次回読み直すだけで安全側に倒れる）。
   */
  private statusCache: { computedAtEpochMs: number; waiting: StoredWaiting[] } | null = null;

  /**
   * 参加・heartbeat兼用。相手が見つかっていれば確定済みのmatchId/seat（冪等）、
   * 見つかっていなければ待機中を返す。呼ぶたびに他の待機者との組み合わせを試みる。
   */
  async join(input: QueueActionInput): Promise<QueueJoinResult> {
    validateActionInput(input);
    return this.ctx.storage.transaction(async (transaction) => {
      const now = Date.now();
      const existing = (await transaction.get<StoredQueue>(QUEUE_STATE_KEY)) ?? emptyQueue();
      const pruned = prunedQueue(existing, now);

      // 既に組まれている相手がいれば、再送・再pollへ同じ結果を冪等に返す。
      const alreadyMatched = pruned.matches[input.accountId];
      if (alreadyMatched) {
        await transaction.put(QUEUE_STATE_KEY, pruned);
        return {
          state: 'matched',
          matchId: alreadyMatched.matchId,
          seed: alreadyMatched.seed,
          seat: alreadyMatched.seat,
        } as const;
      }

      const selfWaitingIndex = pruned.waiting.findIndex((entry) => entry.accountId === input.accountId);
      const partnerIndex = pruned.waiting.findIndex((entry) => entry.accountId !== input.accountId);

      if (partnerIndex !== -1) {
        const partner = pruned.waiting[partnerIndex]!;
        const remainingWaiting = pruned.waiting.filter((_, index) => index !== partnerIndex && index !== selfWaitingIndex);
        const matchId = `pvp-${crypto.randomUUID()}`;
        const seed = randomUint32();
        const next: StoredQueue = {
          waiting: remainingWaiting,
          matches: {
            ...pruned.matches,
            [input.accountId]: {
              matchId,
              seed,
              seat: 'second',
              opponentAccountId: partner.accountId,
              createdAtEpochMs: now,
            },
            [partner.accountId]: {
              matchId,
              seed,
              seat: 'first',
              opponentAccountId: input.accountId,
              createdAtEpochMs: now,
            },
          },
        };
        await transaction.put(QUEUE_STATE_KEY, next);
        return { state: 'matched', matchId, seed, seat: 'second' } as const;
      }

      // 相手がいなければ自分を待機列へ（既に並んでいれば元のqueuedAtEpochMsを保って公平さを保つ）。
      const waitingSinceEpochMs =
        selfWaitingIndex !== -1 ? pruned.waiting[selfWaitingIndex]!.queuedAtEpochMs : now;
      const refreshedSelf: StoredWaiting = {
        accountId: input.accountId,
        sessionId: input.sessionId,
        sessionVersion: input.sessionVersion,
        queuedAtEpochMs: waitingSinceEpochMs,
      };
      const nextWaiting =
        selfWaitingIndex !== -1
          ? pruned.waiting.map((entry, index) => (index === selfWaitingIndex ? refreshedSelf : entry))
          : [...pruned.waiting, refreshedSelf];
      await transaction.put(QUEUE_STATE_KEY, { waiting: nextWaiting, matches: pruned.matches });
      return { state: 'waiting', waitingSinceEpochMs } as const;
    });
  }

  /** 待機列から抜ける。既に相手が見つかっている場合は対象外（キャンセル不可、not_waitingを返す）。 */
  async cancel(input: QueueActionInput): Promise<QueueCancelResult> {
    validateActionInput(input);
    return this.ctx.storage.transaction(async (transaction) => {
      const now = Date.now();
      const existing = (await transaction.get<StoredQueue>(QUEUE_STATE_KEY)) ?? emptyQueue();
      const pruned = prunedQueue(existing, now);
      const index = pruned.waiting.findIndex((entry) => entry.accountId === input.accountId);
      if (index === -1) {
        await transaction.put(QUEUE_STATE_KEY, pruned);
        return { state: 'not_waiting' } as const;
      }
      const nextWaiting = pruned.waiting.filter((_, entryIndex) => entryIndex !== index);
      await transaction.put(QUEUE_STATE_KEY, { waiting: nextWaiting, matches: pruned.matches });
      return { state: 'cancelled' } as const;
    });
  }

  /**
   * OLG-403: 参加前に見せる「待機者なし/相手が待機中」。自分自身・確保済み・heartbeat切れを
   * 除いた有効な待機者がいれば`available`、いなければ`none`を返す（名前・レート・人数は返さない）。
   * 書き込みを伴わない読み取り専用のため、`QUEUE_STATUS_CACHE_TTL_MS`だけ待機者一覧を
   * インスタンス内にキャッシュして参照読み取りを減らす。
   */
  async status(input: QueueActionInput): Promise<QueueStatusResult> {
    validateActionInput(input);
    const now = Date.now();
    let waiting: StoredWaiting[];
    if (this.statusCache && now - this.statusCache.computedAtEpochMs < QUEUE_STATUS_CACHE_TTL_MS) {
      waiting = this.statusCache.waiting;
    } else {
      const existing = (await this.ctx.storage.get<StoredQueue>(QUEUE_STATE_KEY)) ?? emptyQueue();
      waiting = prunedQueue(existing, now).waiting;
      this.statusCache = { computedAtEpochMs: now, waiting };
    }
    const others = waiting.filter((entry) => entry.accountId !== input.accountId);
    return { presence: others.length > 0 ? 'available' : 'none' };
  }
}

export interface QueueNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): QueueCoordinatorPort;
}

export interface QueueCoordinatorPort {
  join(input: QueueActionInput): Promise<QueueJoinResult>;
  cancel(input: QueueActionInput): Promise<QueueCancelResult>;
  status(input: QueueActionInput): Promise<QueueStatusResult>;
}

export interface QueueBindings {
  QUEUE_DO?: QueueNamespace;
}

/** 初期版はDuelSpaceDOと同じ単一ロケールの単一queueのみ。 */
export const QUEUE_DEFAULT_ID = 'ja-JP';

export function queueCoordinatorStub(bindings: QueueBindings): QueueCoordinatorPort {
  const namespace = bindings.QUEUE_DO;
  if (!namespace) throw new Error('QUEUE_UNAVAILABLE');
  return namespace.get(namespace.idFromName(QUEUE_DEFAULT_ID));
}
