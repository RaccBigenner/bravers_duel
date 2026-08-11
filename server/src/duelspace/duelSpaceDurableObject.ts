import { DurableObject } from 'cloudflare:workers';
import {
  parseDuelSpaceActorId,
  type DuelSpaceActor,
  type DuelSpaceActorId,
  type DuelSpaceResponse,
} from '@bravers/protocol';

/**
 * OLG-400: デュエルスペース（G4）の共通actor/presenceの土台。
 *
 * 設計: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 3.3・10.2の`DuelSpaceDO`。
 * NPCとプレイヤーを同じ「店内にいるデュエリスト」レイヤーへ、同じ大きさの名札として並べる。
 *
 * **意図的に縮小した範囲（土台のみ）:**
 * - CHチャット・カウンター/常連席のような場所分けはG5以降のスコープで持ち込まない
 *   （このDOは`locale`単位の単一スペースのみを扱い、`channel_number`は未使用）
 * - PLAYER同士の直接対戦申請（OLG-401）・観戦（OLG-305のspectator projectionをDuelSpace側で
 *   案内する導線）はまだ無い。actor一覧には出すが`interactions`は常に空
 * - presenceはWebSocket broadcastではなく、client側の定期heartbeat（enter/leave）による
 *   pollベース。実時間性はheartbeat間隔に依存する。WS化は後続の別増分とする
 * - NPCは固定カタログ（アカウント/所持カードに紐付かない）。design docの`npc`/`npc_node`
 *   （tier・段階解放・専用会話）はNPC進行コンテンツという別スコープの大きな機能で、ここでは
 *   NPC選択に関わらず単一の「NPC対戦」（`POST /matches/npc`）へ収束する
 * - アカウントには表示名の概念がまだ無い（ゲスト前提の匿名アカウント基盤のため）。
 *   PLAYER actorの表示名はaccountIdから決定的に導出した非識別な符丁
 *   （例: 「しろたぬきの42」）で、実名/連携名は一切使わない
 */

const PRESENCE_STATE_KEY = 'duel-space-presence-v1';

/** heartbeat間隔（client側は8秒想定）の3倍弱。取りこぼし1回分は許容する。 */
export const DUEL_SPACE_PRESENCE_TTL_MS = 25_000;

export interface DuelSpaceActionInput {
  accountId: string;
}

interface StoredPresence {
  [accountId: string]: { lastSeenEpochMs: number };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function plainExactObject(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function validateActionInput(input: DuelSpaceActionInput): void {
  if (
    !plainExactObject(input, ['accountId']) ||
    typeof input.accountId !== 'string' ||
    !UUID_PATTERN.test(input.accountId)
  ) {
    throw new TypeError('DUEL_SPACE_ACTION_INPUT_INVALID');
  }
}

/** NPC戦（`POST /matches/npc`）は現状どのNPCを選んでも同じ単一対戦へ収束するため、
 * カタログはUIの見た目（誰と対戦するように見えるか）だけを担う表示用データ。
 * 実データはG2のstarter候補4種（starters.json）と同じ4アーキタイプを流用する
 * （新しいNPC固有コンテンツを増やさず、既存の承認済み資産だけで土台を作るため）。
 */
const NPC_CATALOG: readonly { id: string; displayName: string; portraitKey: string }[] = [
  { id: 'npc-slash', displayName: '剣聖の一閃', portraitKey: '1-A003-USR' },
  { id: 'npc-frost', displayName: '氷獄の女王', portraitKey: '1-A008-SSR' },
  { id: 'npc-choir', displayName: '聖歌隊', portraitKey: '1-A019-R' },
  { id: 'npc-spear', displayName: '槍衾の陣', portraitKey: '1-A011-SR' },
];

/** accountIdから非識別な表示名を決定的に導出する（実名/連携名は使わない）。 */
const NICKNAME_WORDS = [
  'しろたぬき', 'あおぎつね', 'くろひょう', 'はるうさぎ',
  'なつりす', 'あきふくろう', 'ふゆくま', 'つきねこ',
  'ほしいぬ', 'かぜとり', 'なみいるか', 'やまやぎ',
  'もりしか', 'いわとかげ', 'はなちょう', 'くもひつじ',
] as const;

function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function anonymizedDisplayName(accountId: string): string {
  const word = NICKNAME_WORDS[fnv1a(`nickname:${accountId}`) % NICKNAME_WORDS.length];
  const suffix = (fnv1a(`suffix:${accountId}`) % 90) + 10;
  return `${word}の${suffix}`;
}

function requireActorId(raw: string): DuelSpaceActorId {
  const parsed = parseDuelSpaceActorId(raw);
  if (!parsed) throw new Error('DUEL_SPACE_ACTOR_ID_INVALID');
  return parsed;
}

function anonymizedActorId(accountId: string): DuelSpaceActorId {
  return requireActorId(`player-${fnv1a(`actor:${accountId}`).toString(16).padStart(8, '0')}`);
}

function npcActors(): DuelSpaceActor[] {
  return NPC_CATALOG.map((npc) => ({
    actorId: requireActorId(npc.id),
    actorKind: 'npc',
    displayName: npc.displayName,
    portraitKey: npc.portraitKey,
    status: 'open',
    interactions: ['battle'],
  }));
}

function playerActors(presence: StoredPresence, nowEpochMs: number, excludeAccountId: string | null): DuelSpaceActor[] {
  return Object.entries(presence)
    .filter(([accountId, entry]) => accountId !== excludeAccountId && nowEpochMs - entry.lastSeenEpochMs <= DUEL_SPACE_PRESENCE_TTL_MS)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([accountId]) => ({
      actorId: anonymizedActorId(accountId),
      actorKind: 'player',
      displayName: anonymizedDisplayName(accountId),
      portraitKey: 'player',
      status: 'open',
      // OLG-401（直接対戦申請）が無いためPLAYER actorは常に非interactive。
      interactions: [],
    }));
}

function prunedPresence(presence: StoredPresence, nowEpochMs: number): StoredPresence {
  const next: StoredPresence = {};
  for (const [accountId, entry] of Object.entries(presence)) {
    if (nowEpochMs - entry.lastSeenEpochMs <= DUEL_SPACE_PRESENCE_TTL_MS) next[accountId] = entry;
  }
  return next;
}

export class DuelSpaceDO extends DurableObject<Env> {
  /** 入室・heartbeat兼用。呼ぶたびにpresenceを更新し、最新のactor一覧を返す。 */
  async enter(input: DuelSpaceActionInput): Promise<DuelSpaceResponse> {
    validateActionInput(input);
    return this.ctx.storage.transaction(async (transaction) => {
      const now = Date.now();
      const existing = (await transaction.get<StoredPresence>(PRESENCE_STATE_KEY)) ?? {};
      const next: StoredPresence = {
        ...prunedPresence(existing, now),
        [input.accountId]: { lastSeenEpochMs: now },
      };
      await transaction.put(PRESENCE_STATE_KEY, next);
      return {
        type: 'duelSpace',
        updatedAtEpochMs: now,
        actors: [...npcActors(), ...playerActors(next, now, input.accountId)],
      };
    });
  }

  /** 退室。画面を離れる時に呼ぶ（呼ばれなくてもTTL経過で自然に一覧から消える）。 */
  async leave(input: DuelSpaceActionInput): Promise<void> {
    validateActionInput(input);
    await this.ctx.storage.transaction(async (transaction) => {
      const now = Date.now();
      const existing = (await transaction.get<StoredPresence>(PRESENCE_STATE_KEY)) ?? {};
      const next = prunedPresence(existing, now);
      delete next[input.accountId];
      await transaction.put(PRESENCE_STATE_KEY, next);
    });
  }
}

export interface DuelSpaceNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DuelSpaceCoordinatorPort;
}

export interface DuelSpaceCoordinatorPort {
  enter(input: DuelSpaceActionInput): Promise<DuelSpaceResponse>;
  leave(input: DuelSpaceActionInput): Promise<void>;
}

export interface DuelSpaceBindings {
  DUEL_SPACE_DO?: DuelSpaceNamespace;
}

/** 初期版は単一ロケールの単一スペースのみ（3.3・10.2参照）。 */
export const DUEL_SPACE_DEFAULT_ID = 'ja-JP';

export function duelSpaceCoordinatorStub(bindings: DuelSpaceBindings): DuelSpaceCoordinatorPort {
  const namespace = bindings.DUEL_SPACE_DO;
  if (!namespace) throw new Error('DUEL_SPACE_UNAVAILABLE');
  return namespace.get(namespace.idFromName(DUEL_SPACE_DEFAULT_ID));
}
