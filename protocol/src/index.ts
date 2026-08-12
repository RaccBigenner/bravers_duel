/**
 * OLG-126でviewer別event cursor、reload sync、HTTP recovery DTOを固定した入口。
 * authoritative snapshot/raw engine eventはserver内部限定。
 */
export const PROTOCOL_SCAFFOLD = {
  version: 'OLG-126',
  operational: true,
} as const;

export type ProtocolScaffold = typeof PROTOCOL_SCAFFOLD;

function plainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
): boolean {
  const keys = Object.keys(value);
  return (
    required.every((key) => Object.hasOwn(value, key)) && keys.every((key) => allowed.includes(key))
  );
}

function nonNegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

/**
 * 1試合の中だけで有効なカード個体ID。globalな所持instance IDとは別物。
 * 実値はserverが試合ごとに128-bit乱数から生成し、clientはopaque値として扱う。
 */
declare const battleCardIdBrand: unique symbol;
export type BattleCardId = `bc_${string}` & {
  readonly [battleCardIdBrand]: true;
};

export const BATTLE_CARD_ID_PATTERN = /^bc_[0-9a-f]{32}$/;

/** trust boundaryでopaque IDの形式だけを検証する。所有・zone・生存期間はserver台帳で検証する。 */
export function parseBattleCardId(value: unknown): BattleCardId | null {
  return typeof value === 'string' && BATTLE_CARD_ID_PATTERN.test(value)
    ? (value as BattleCardId)
    : null;
}

/** OLG-123で固定するaction種別。transportを開くのは後続OLG。 */
export const MATCH_ACTION_TYPES = [
  'playSkill',
  'playCharacter',
  'playEquipment',
  'playField',
  'turnStartAbility',
  'skipTurnStart',
  'endPlay',
  'playGuard',
  'pass',
  'charge',
  'endTurn',
] as const;

export type MatchActionType = (typeof MATCH_ACTION_TYPES)[number];

/**
 * clientが送る行動意図。手札位置は信用せずbattleCardIdからserverが現在位置を引く。
 * numberの整数・範囲と枝ごとのexact schemaはserver境界で検証する。
 */
export type MatchAction =
  | {
      type: 'playSkill';
      battleCardId: BattleCardId;
      healTargetSlot?: number;
      targetSlot?: number;
      usingCharacterSlot?: number;
    }
  | { type: 'playCharacter'; battleCardId: BattleCardId }
  | {
      type: 'playEquipment';
      battleCardId: BattleCardId;
      targetCharacterSlot: number;
    }
  | { type: 'playField'; battleCardId: BattleCardId }
  | { type: 'turnStartAbility'; characterSlot: number }
  | { type: 'skipTurnStart' }
  | { type: 'endPlay' }
  | { type: 'playGuard'; battleCardId: BattleCardId }
  | { type: 'pass' }
  | { type: 'charge'; battleCardId: BattleCardId }
  | { type: 'endTurn' };

const MATCH_ACTION_KEYS: Record<MatchAction['type'], readonly string[]> = {
  playSkill: ['type', 'battleCardId', 'healTargetSlot', 'targetSlot', 'usingCharacterSlot'],
  playCharacter: ['type', 'battleCardId'],
  playEquipment: ['type', 'battleCardId', 'targetCharacterSlot'],
  playField: ['type', 'battleCardId'],
  turnStartAbility: ['type', 'characterSlot'],
  skipTurnStart: ['type'],
  endPlay: ['type'],
  playGuard: ['type', 'battleCardId'],
  pass: ['type'],
  charge: ['type', 'battleCardId'],
  endTurn: ['type'],
};

/** protocol actionの枝ごとのexact runtime decoder。rules上の合法性はserverが別途検証する。 */
export function parseMatchAction(value: unknown): MatchAction | null {
  if (!plainObject(value) || typeof value.type !== 'string') return null;
  const type = value.type as MatchAction['type'];
  if (!Object.hasOwn(MATCH_ACTION_KEYS, type)) return null;
  const allowed = MATCH_ACTION_KEYS[type];

  switch (type) {
    case 'playSkill': {
      if (!exactKeys(value, allowed, ['type', 'battleCardId'])) return null;
      const battleCardId = parseBattleCardId(value.battleCardId);
      if (!battleCardId) return null;
      for (const key of ['healTargetSlot', 'targetSlot', 'usingCharacterSlot'] as const) {
        if (Object.hasOwn(value, key) && !nonNegativeSafeInteger(value[key])) return null;
      }
      return {
        type,
        battleCardId,
        ...(Object.hasOwn(value, 'healTargetSlot')
          ? { healTargetSlot: value.healTargetSlot as number }
          : {}),
        ...(Object.hasOwn(value, 'targetSlot') ? { targetSlot: value.targetSlot as number } : {}),
        ...(Object.hasOwn(value, 'usingCharacterSlot')
          ? { usingCharacterSlot: value.usingCharacterSlot as number }
          : {}),
      };
    }
    case 'playCharacter':
    case 'playField':
    case 'playGuard':
    case 'charge': {
      if (!exactKeys(value, allowed, ['type', 'battleCardId'])) return null;
      const battleCardId = parseBattleCardId(value.battleCardId);
      return battleCardId ? { type, battleCardId } : null;
    }
    case 'playEquipment': {
      if (!exactKeys(value, allowed, ['type', 'battleCardId', 'targetCharacterSlot'])) {
        return null;
      }
      const battleCardId = parseBattleCardId(value.battleCardId);
      return battleCardId && nonNegativeSafeInteger(value.targetCharacterSlot)
        ? { type, battleCardId, targetCharacterSlot: value.targetCharacterSlot }
        : null;
    }
    case 'turnStartAbility':
      return exactKeys(value, allowed, ['type', 'characterSlot']) &&
        nonNegativeSafeInteger(value.characterSlot)
        ? { type, characterSlot: value.characterSlot }
        : null;
    case 'skipTurnStart':
    case 'endPlay':
    case 'pass':
    case 'endTurn':
      return exactKeys(value, allowed, ['type']) ? { type } : null;
  }
}

declare const matchIdBrand: unique symbol;
export type MatchId = string & { readonly [matchIdBrand]: true };
export const MATCH_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function parseMatchId(value: unknown): MatchId | null {
  return typeof value === 'string' && MATCH_ID_PATTERN.test(value) ? (value as MatchId) : null;
}

declare const matchCommandIdBrand: unique symbol;
export type MatchCommandId = `cmd_${string}` & {
  readonly [matchCommandIdBrand]: true;
};
export const MATCH_COMMAND_ID_PATTERN = /^cmd_[0-9a-f]{32}$/;

export function parseMatchCommandId(value: unknown): MatchCommandId | null {
  return typeof value === 'string' && MATCH_COMMAND_ID_PATTERN.test(value)
    ? (value as MatchCommandId)
    : null;
}

declare const matchRevisionBrand: unique symbol;
export type MatchRevision = number & { readonly [matchRevisionBrand]: true };
/** increment可能な最大値を残す。通常の試合では到達不能だがoverflowを曖昧にしない。 */
export const MAX_MATCH_REVISION = Number.MAX_SAFE_INTEGER - 1;

export function parseMatchRevision(value: unknown): MatchRevision | null {
  return nonNegativeSafeInteger(value) && value <= MAX_MATCH_REVISION
    ? (value as MatchRevision)
    : null;
}

/** action schema判定前にcommandId重複とrevisionを確認するための二段decode用。 */
export interface MatchCommandCandidate {
  matchId: MatchId;
  commandId: MatchCommandId;
  expectedRevision: MatchRevision;
  action: unknown;
}

export interface MatchCommandEnvelope extends Omit<MatchCommandCandidate, 'action'> {
  action: MatchAction;
}

const MATCH_COMMAND_KEYS = ['matchId', 'commandId', 'expectedRevision', 'action'] as const;

export function parseMatchCommandCandidate(value: unknown): MatchCommandCandidate | null {
  if (!plainObject(value) || !exactKeys(value, MATCH_COMMAND_KEYS, MATCH_COMMAND_KEYS)) {
    return null;
  }
  const matchId = parseMatchId(value.matchId);
  const commandId = parseMatchCommandId(value.commandId);
  const expectedRevision = parseMatchRevision(value.expectedRevision);
  return matchId && commandId && expectedRevision !== null
    ? { matchId, commandId, expectedRevision, action: value.action }
    : null;
}

export function parseMatchCommandEnvelope(value: unknown): MatchCommandEnvelope | null {
  const candidate = parseMatchCommandCandidate(value);
  if (!candidate) return null;
  const action = parseMatchAction(candidate.action);
  return action ? { ...candidate, action } : null;
}

export const MATCH_COMMAND_ERROR_CODES = [
  'MATCH_COMMAND_ID_CONFLICT',
  'MATCH_REVISION_MISMATCH',
  'MATCH_ACTION_INVALID',
  'MATCH_ALREADY_TERMINAL',
] as const;

export type MatchCommandErrorCode = (typeof MATCH_COMMAND_ERROR_CODES)[number];

interface MatchCommandResultBase {
  type: 'matchCommandResult';
  matchId: MatchId;
  commandId: MatchCommandId;
}

export interface MatchCommandAcceptedResult extends MatchCommandResultBase {
  state: 'accepted';
  baseRevision: MatchRevision;
  revision: MatchRevision;
}

export interface MatchCommandRevisionMismatchResult extends MatchCommandResultBase {
  state: 'rejected';
  errorCode: 'MATCH_REVISION_MISMATCH';
  revision: MatchRevision;
  relation: 'stale' | 'ahead';
}

export interface MatchCommandActionOrTerminalRejectedResult extends MatchCommandResultBase {
  state: 'rejected';
  errorCode: 'MATCH_ACTION_INVALID' | 'MATCH_ALREADY_TERMINAL';
  revision: MatchRevision;
}

export interface MatchCommandIdConflictResult extends MatchCommandResultBase {
  state: 'rejected';
  errorCode: 'MATCH_COMMAND_ID_CONFLICT';
  originalRevision: MatchRevision;
}

/** error codeごとに許可fieldを分け、relation/revisionの意味を曖昧にしないreceipt。 */
export type MatchCommandResult =
  | MatchCommandAcceptedResult
  | MatchCommandRevisionMismatchResult
  | MatchCommandActionOrTerminalRejectedResult
  | MatchCommandIdConflictResult;

const MATCH_COMMAND_RESULT_BASE_KEYS = ['type', 'state', 'matchId', 'commandId'] as const;
const MATCH_COMMAND_ACCEPTED_RESULT_KEYS = [
  ...MATCH_COMMAND_RESULT_BASE_KEYS,
  'baseRevision',
  'revision',
] as const;
const MATCH_COMMAND_REVISION_MISMATCH_RESULT_KEYS = [
  ...MATCH_COMMAND_RESULT_BASE_KEYS,
  'errorCode',
  'revision',
  'relation',
] as const;
const MATCH_COMMAND_ACTION_OR_TERMINAL_RESULT_KEYS = [
  ...MATCH_COMMAND_RESULT_BASE_KEYS,
  'errorCode',
  'revision',
] as const;
const MATCH_COMMAND_ID_CONFLICT_RESULT_KEYS = [
  ...MATCH_COMMAND_RESULT_BASE_KEYS,
  'errorCode',
  'originalRevision',
] as const;

/** SQLiteやwireからreceiptを戻すtrust boundary用のexact decoder。 */
export function parseMatchCommandResult(value: unknown): MatchCommandResult | null {
  if (
    !plainObject(value) ||
    value.type !== 'matchCommandResult' ||
    (value.state !== 'accepted' && value.state !== 'rejected')
  ) {
    return null;
  }
  const matchId = parseMatchId(value.matchId);
  const commandId = parseMatchCommandId(value.commandId);
  if (!matchId || !commandId) return null;

  if (value.state === 'accepted') {
    if (!exactKeys(value, MATCH_COMMAND_ACCEPTED_RESULT_KEYS, MATCH_COMMAND_ACCEPTED_RESULT_KEYS)) {
      return null;
    }
    const baseRevision = parseMatchRevision(value.baseRevision);
    const revision = parseMatchRevision(value.revision);
    return baseRevision !== null && revision !== null && revision === baseRevision + 1
      ? {
          type: 'matchCommandResult',
          state: 'accepted',
          matchId,
          commandId,
          baseRevision,
          revision,
        }
      : null;
  }

  if (value.errorCode === 'MATCH_REVISION_MISMATCH') {
    if (
      !exactKeys(
        value,
        MATCH_COMMAND_REVISION_MISMATCH_RESULT_KEYS,
        MATCH_COMMAND_REVISION_MISMATCH_RESULT_KEYS,
      ) ||
      (value.relation !== 'stale' && value.relation !== 'ahead')
    ) {
      return null;
    }
    const revision = parseMatchRevision(value.revision);
    return revision === null
      ? null
      : {
          type: 'matchCommandResult',
          state: 'rejected',
          matchId,
          commandId,
          errorCode: 'MATCH_REVISION_MISMATCH',
          revision,
          relation: value.relation,
        };
  }

  if (
    value.errorCode === 'MATCH_ACTION_INVALID' ||
    value.errorCode === 'MATCH_ALREADY_TERMINAL'
  ) {
    if (
      !exactKeys(
        value,
        MATCH_COMMAND_ACTION_OR_TERMINAL_RESULT_KEYS,
        MATCH_COMMAND_ACTION_OR_TERMINAL_RESULT_KEYS,
      )
    ) {
      return null;
    }
    const revision = parseMatchRevision(value.revision);
    return revision === null
      ? null
      : {
          type: 'matchCommandResult',
          state: 'rejected',
          matchId,
          commandId,
          errorCode: value.errorCode,
          revision,
        };
  }

  if (value.errorCode !== 'MATCH_COMMAND_ID_CONFLICT') return null;
  if (
    !exactKeys(
      value,
      MATCH_COMMAND_ID_CONFLICT_RESULT_KEYS,
      MATCH_COMMAND_ID_CONFLICT_RESULT_KEYS,
    )
  ) {
    return null;
  }
  const originalRevision = parseMatchRevision(value.originalRevision);
  return originalRevision === null
    ? null
    : {
        type: 'matchCommandResult',
        state: 'rejected',
        matchId,
        commandId,
        errorCode: 'MATCH_COMMAND_ID_CONFLICT',
      originalRevision,
    };
}

/** OLG-126 browser wireの版。raw engine event cursorとは独立に更新する。 */
export const MATCH_PLAYER_PROJECTION_VERSION = 2 as const;
export const MATCH_VIEWER_EVENT_VERSION = 1 as const;
export const MAX_MATCH_VIEWER_DELTA_BATCHES = 128;
/** MatchDOがauth成功時に返す唯一のplain-text control message。 */
export const MATCH_AUTH_OK = 'auth_ok' as const;

declare const matchSeatTokenBrand: unique symbol;
/** WebSocket接続直後のauthだけに使う、256 bit canonical base64url opaque token。 */
export type MatchSeatToken = string & { readonly [matchSeatTokenBrand]: true };
// 32 bytesの末尾2 padding bitが0であるcanonical base64urlだけを受理する。
export const MATCH_SEAT_TOKEN_PATTERN = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

export function parseMatchSeatToken(value: unknown): MatchSeatToken | null {
  return typeof value === 'string' && MATCH_SEAT_TOKEN_PATTERN.test(value)
    ? (value as MatchSeatToken)
    : null;
}

export interface MatchSeatAuthResume {
  readonly projectionVersion: typeof MATCH_PLAYER_PROJECTION_VERSION;
  readonly viewerEventVersion: typeof MATCH_VIEWER_EVENT_VERSION;
  readonly lastEventSequence: number;
}

/**
 * protocol上は旧2-key frameをresume:nullへ正規化する。
 * wireへserializeするときはnull key自体を送らず、serverのexact schemaを維持する。
 */
export interface MatchSeatAuthClientFrame {
  readonly type: 'auth';
  readonly seatToken: MatchSeatToken;
  readonly resume: MatchSeatAuthResume | null;
}

function parseMatchSeatAuthResume(value: unknown): MatchSeatAuthResume | null {
  if (
    !plainObject(value) ||
    !exactKeys(
      value,
      ['projectionVersion', 'viewerEventVersion', 'lastEventSequence'],
      ['projectionVersion', 'viewerEventVersion', 'lastEventSequence'],
    ) ||
    value.projectionVersion !== MATCH_PLAYER_PROJECTION_VERSION ||
    value.viewerEventVersion !== MATCH_VIEWER_EVENT_VERSION ||
    !nonNegativeSafeInteger(value.lastEventSequence)
  ) {
    return null;
  }
  return Object.freeze({
    projectionVersion: MATCH_PLAYER_PROJECTION_VERSION,
    viewerEventVersion: MATCH_VIEWER_EVENT_VERSION,
    lastEventSequence: value.lastEventSequence,
  });
}

/** server/browser双方が使う、旧2-keyまたはresume付き3-keyのexact decoder。 */
export function parseMatchSeatAuthClientFrame(value: unknown): MatchSeatAuthClientFrame | null {
  if (!plainObject(value) || value.type !== 'auth') return null;
  const hasResume = Object.hasOwn(value, 'resume');
  if (
    !exactKeys(
      value,
      hasResume ? ['type', 'seatToken', 'resume'] : ['type', 'seatToken'],
      hasResume ? ['type', 'seatToken', 'resume'] : ['type', 'seatToken'],
    )
  ) {
    return null;
  }
  const seatToken = parseMatchSeatToken(value.seatToken);
  const resume = hasResume ? parseMatchSeatAuthResume(value.resume) : null;
  if (!seatToken || (hasResume && !resume)) return null;
  return Object.freeze({ type: 'auth', seatToken, resume });
}

/** versionを呼び出し側に委ねず、安全なcursorだけからresume frameを作る。 */
export function createSeatAuthFrame(
  seatToken: unknown,
  lastEventSequence: unknown,
): MatchSeatAuthClientFrame | null {
  const token = parseMatchSeatToken(seatToken);
  if (!token || !nonNegativeSafeInteger(lastEventSequence)) return null;
  return Object.freeze({
    type: 'auth',
    seatToken: token,
    resume: Object.freeze({
      projectionVersion: MATCH_PLAYER_PROJECTION_VERSION,
      viewerEventVersion: MATCH_VIEWER_EVENT_VERSION,
      lastEventSequence,
    }),
  });
}

/** @deprecated createSeatAuthFrameを使う。 */
export const createMatchSeatAuthClientFrame = createSeatAuthFrame;

/** runtimeで偽装された型も再検査し、raw tokenをerrorへ含めずnullで拒否する。 */
export function serializeMatchSeatAuthClientFrame(value: unknown): string | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, ['type', 'seatToken', 'resume'], ['type', 'seatToken', 'resume']) ||
    value.type !== 'auth'
  ) {
    return null;
  }
  const normalizedCandidate = value.resume === null
    ? { type: value.type, seatToken: value.seatToken }
    : { type: value.type, seatToken: value.seatToken, resume: value.resume };
  const frame = parseMatchSeatAuthClientFrame(normalizedCandidate);
  if (!frame) return null;
  return JSON.stringify(
    frame.resume === null
      ? { type: frame.type, seatToken: frame.seatToken }
      : { type: frame.type, seatToken: frame.seatToken, resume: frame.resume },
  );
}

export type MatchProjectionPlayerIndex = 0 | 1;
export type MatchProjectionPhase = 'choice' | 'play' | 'guard' | 'charge' | 'finished';
export type MatchViewerSeat = 'player-1' | 'player-2';

export interface MatchPublicCardProjection {
  battleCardId: BattleCardId;
  printingId: string;
}

export interface MatchCharacterProjection {
  card: MatchPublicCardProjection;
  damage: number;
  addedAttributes: string[];
  equipment: MatchPublicCardProjection | null;
}

export interface MatchPrivateHandProjection {
  visibility: 'private';
  cards: MatchPublicCardProjection[];
}

export interface MatchHiddenHandProjection {
  visibility: 'hidden';
  count: number;
}

export interface MatchPlayerBoardProjection {
  player: MatchProjectionPlayerIndex;
  deckCount: number;
  hand: MatchPrivateHandProjection | MatchHiddenHandProjection;
  trash: MatchPublicCardProjection[];
  apCount: number;
  characters: MatchCharacterProjection[];
  actorSlot: number;
  skillsUsedThisTurn: number;
  nextSkillCostDelta: number;
  nextDrawDelta: number;
  actorLockUntilTurn: number;
  incomingDamageReduction: { value: number; untilTurn: number } | null;
  chargedThisTurn: number;
}

export interface MatchPendingAttackProjection {
  skillPrintingId: string;
  value: number;
  targeting: 'actor' | 'all' | 'standby' | 'choose';
  chosenSlot?: number;
  noGuard: boolean;
  attackerSlot: number;
  suppressRotate: boolean;
  guard: { characterSlot: number; value: number } | null;
}

export interface MatchFieldProjection extends MatchPublicCardProjection {
  owner: MatchProjectionPlayerIndex;
}

export type MatchTerminalProjection =
  | {
      state: 'finished';
      winner: MatchProjectionPlayerIndex | null;
      reason: 'wipeout' | 'deckout' | 'turnLimit';
    }
  | {
      state: 'cancelled';
      winner: null;
      reason: 'server_cancelled' | 'start_failed';
    }
  | {
      state: 'abandoned';
      /**
       * OLG-301: NPC戦は常に1（NPC固定）。PvPは離脱していない側のMatchProjectionPlayerIndex
       * になる（0=player-1, 1=player-2）。
       */
      winner: MatchProjectionPlayerIndex;
      /** OLG-303: 'timeout'は設計11.5のTIMEOUT敗北（チェスクロック使い切り／大きな時間切れ）。 */
      reason: 'player_abandoned' | 'timeout';
    };

/**
 * viewerに見せてよい事実だけを表すevent。raw BattleEventはwireに使わない。
 * hidden card ID、free-form info、ability labelを表現できないallowlistに限定する。
 */
export type MatchViewerEvent =
  | { type: 'battleStarted'; firstPlayer: MatchProjectionPlayerIndex }
  | { type: 'bonusCharge'; player: MatchProjectionPlayerIndex; count: number }
  | { type: 'turnStarted'; turn: number; player: MatchProjectionPlayerIndex }
  | { type: 'cardsDrawn'; player: MatchProjectionPlayerIndex; count: number }
  | {
      type: 'cardsCharged';
      player: MatchProjectionPlayerIndex;
      source: 'hand' | 'deck' | 'trash' | 'allHand';
      count: number;
    }
  | { type: 'cardsDiscarded'; player: MatchProjectionPlayerIndex; count: number }
  | { type: 'cardsMilled'; player: MatchProjectionPlayerIndex; count: number }
  | { type: 'apDiscarded'; player: MatchProjectionPlayerIndex; count: number }
  | { type: 'trashReturnedToDeck'; player: MatchProjectionPlayerIndex; count: number }
  | {
      type: 'skillPlayed';
      player: MatchProjectionPlayerIndex;
      characterSlot: number;
      printingId: string;
    }
  | { type: 'characterPlayed'; player: MatchProjectionPlayerIndex; printingId: string }
  | {
      type: 'cardCastFromDeck';
      player: MatchProjectionPlayerIndex;
      characterSlot: number;
      printingId: string;
    }
  | {
      type: 'attackDeclared';
      player: MatchProjectionPlayerIndex;
      characterSlot: number;
      printingId: string;
      value: number;
      noGuard: boolean;
    }
  | {
      type: 'guardPlayed';
      player: MatchProjectionPlayerIndex;
      characterSlot: number;
      printingId: string;
      before: number;
      after: number;
    }
  | {
      type: 'equipmentPlayed';
      player: MatchProjectionPlayerIndex;
      characterSlot: number;
      printingId: string;
      removedPrintingId?: string;
    }
  | {
      type: 'equipmentDestroyed';
      player: MatchProjectionPlayerIndex;
      characterSlot: number;
      printingId: string;
    }
  | {
      type: 'fieldPlayed';
      player: MatchProjectionPlayerIndex;
      printingId: string;
      replacedPrintingId?: string;
    }
  | {
      type: 'powerChanged';
      player: MatchProjectionPlayerIndex;
      characterSlot: number;
      amount: number;
      total: number;
    }
  | { type: 'guardBoosted'; player: MatchProjectionPlayerIndex; amount: number; remaining: number }
  | {
      type: 'damageTaken';
      player: MatchProjectionPlayerIndex;
      characterSlot: number;
      amount: number;
      hpLeft: number;
      sourcePrintingId?: string;
    }
  | { type: 'standbyImmune'; player: MatchProjectionPlayerIndex; characterSlot: number }
  | {
      type: 'healed';
      player: MatchProjectionPlayerIndex;
      characterSlot: number;
      amount: number;
    }
  | { type: 'characterKnockedOut'; player: MatchProjectionPlayerIndex; characterSlot: number }
  | {
      type: 'characterRevived';
      player: MatchProjectionPlayerIndex;
      characterSlot: number;
      hp: number;
    }
  | {
      type: 'actorChanged';
      player: MatchProjectionPlayerIndex;
      characterSlot: number;
      forced: boolean;
    }
  | { type: 'actorLocked'; player: MatchProjectionPlayerIndex; untilTurn: number }
  | { type: 'actorUnlocked'; player: MatchProjectionPlayerIndex }
  | { type: 'actorLockBlocked'; player: MatchProjectionPlayerIndex }
  | { type: 'deckOut'; player: MatchProjectionPlayerIndex }
  | { type: 'matchEnded'; result: MatchTerminalProjection };

/** sequenceはviewerごとの連続batch cursor。0はまだbatchを適用していない状態。 */
export interface MatchViewerEventBatch {
  sequence: number;
  /** hidden-only stepでも空配列を残し、cursorをraw event内容から独立させる。 */
  events: MatchViewerEvent[];
}

export type MatchViewerSnapshotReason =
  | 'initial'
  | 'cursor_gap'
  | 'cursor_ahead'
  | 'delta_too_large';

export type MatchViewerSync =
  | {
      type: 'matchViewerSync';
      mode: 'snapshot';
      reason: MatchViewerSnapshotReason;
      eventSequence: number;
    }
  | {
      type: 'matchViewerSync';
      mode: 'delta';
      afterEventSequence: number;
      batches: MatchViewerEventBatch[];
    };

/**
 * allowlistだけで組み立てるviewer別盤面。
 * raw BattleState/event/header/hash/seedと相手hidden zoneの配列は型として存在させない。
 */
export interface MatchPlayerProjection {
  type: 'matchPlayerProjection';
  projectionVersion: typeof MATCH_PLAYER_PROJECTION_VERSION;
  matchId: MatchId;
  viewerSeat: MatchViewerSeat;
  viewerPlayer: MatchProjectionPlayerIndex;
  revision: MatchRevision;
  viewerEventVersion: typeof MATCH_VIEWER_EVENT_VERSION;
  /** viewer別の最後に適用済みbatch cursor。raw engine event countではない。 */
  eventSequence: number;
  contentVersion: string;
  formatVersionId: string;
  turn: number;
  activePlayer: MatchProjectionPlayerIndex;
  phase: MatchProjectionPhase;
  firstPlayer: MatchProjectionPlayerIndex;
  pendingAttack: MatchPendingAttackProjection | null;
  field: MatchFieldProjection | null;
  players: [MatchPlayerBoardProjection, MatchPlayerBoardProjection];
  winner: MatchProjectionPlayerIndex | null;
  endReason: 'wipeout' | 'deckout' | 'turnLimit' | null;
  terminal: MatchTerminalProjection | null;
  legalActions: MatchAction[];
}

/** OLG-305 招待観戦用projectionの版。player projectionとは独立に進める。 */
export const MATCH_SPECTATOR_PROJECTION_VERSION = 1 as const;

/**
 * 観戦者はどちらのseatでもないため、battleCardId（hidden zoneの個体IDと紐づく
 * targeting用wire ID）を一切持たせない。printingIdのみのallowlist card。
 */
export interface MatchSpectatorCardProjection {
  printingId: string;
}

export interface MatchSpectatorCharacterProjection {
  card: MatchSpectatorCardProjection;
  damage: number;
  addedAttributes: string[];
  equipment: MatchSpectatorCardProjection | null;
}

export interface MatchSpectatorPlayerBoardProjection {
  player: MatchProjectionPlayerIndex;
  deckCount: number;
  /** 観戦者には常にhidden。両playerとも同じ形で、visibilityで揺れないよう固定する。 */
  hand: MatchHiddenHandProjection;
  trash: MatchSpectatorCardProjection[];
  apCount: number;
  characters: MatchSpectatorCharacterProjection[];
  actorSlot: number;
  skillsUsedThisTurn: number;
  nextSkillCostDelta: number;
  nextDrawDelta: number;
  actorLockUntilTurn: number;
  incomingDamageReduction: { value: number; untilTurn: number } | null;
  chargedThisTurn: number;
}

export interface MatchSpectatorFieldProjection {
  printingId: string;
  owner: MatchProjectionPlayerIndex;
}

/**
 * allowlistだけで組み立てる観戦者専用盤面。
 * MatchPlayerProjectionと違いviewerSeat/legalActionsを持たない（観戦者は操作しない）。
 * card個体を指すbattleCardIdはfield/characters/equipment/trashのどこにも出さない。
 */
export interface MatchSpectatorProjection {
  type: 'matchSpectatorProjection';
  projectionVersion: typeof MATCH_SPECTATOR_PROJECTION_VERSION;
  matchId: MatchId;
  revision: MatchRevision;
  viewerEventVersion: typeof MATCH_VIEWER_EVENT_VERSION;
  eventSequence: number;
  contentVersion: string;
  formatVersionId: string;
  turn: number;
  activePlayer: MatchProjectionPlayerIndex;
  phase: MatchProjectionPhase;
  firstPlayer: MatchProjectionPlayerIndex;
  pendingAttack: MatchPendingAttackProjection | null;
  field: MatchSpectatorFieldProjection | null;
  players: [MatchSpectatorPlayerBoardProjection, MatchSpectatorPlayerBoardProjection];
  winner: MatchProjectionPlayerIndex | null;
  endReason: 'wipeout' | 'deckout' | 'turnLimit' | null;
  terminal: MatchTerminalProjection | null;
}

export interface MatchCommandClientFrame {
  type: 'matchCommand';
  command: MatchCommandCandidate;
}

export interface MatchProjectionServerFrame {
  type: 'matchProjection';
  projection: MatchPlayerProjection;
  sync: MatchViewerSync;
}

export interface MatchCommandUpdateServerFrame {
  type: 'matchCommandUpdate';
  receipt: MatchCommandResult;
  projection: MatchPlayerProjection;
  sync: MatchViewerSync;
}

export type MatchServerFrame = MatchProjectionServerFrame | MatchCommandUpdateServerFrame;

export interface ActiveMatchDescriptor {
  /** OLG-301: room/queue発の対戦は'pvp'。既存のNPC戦discoveryは引き続き'npc'のみを返す。 */
  kind: 'npc' | 'pvp';
  matchId: MatchId;
  seat: MatchViewerSeat;
  state: 'provisioning' | 'active' | 'terminal';
}

export interface ActiveMatchResponse {
  type: 'activeMatch';
  match: ActiveMatchDescriptor | null;
}

export interface MatchSeatTokenResponse {
  seatToken: MatchSeatToken;
  /** serverがDate#toISOStringで返すUTC expiry。 */
  expiresAt: string;
}

export interface MatchReceiptResponse {
  type: 'matchReceipt';
  matchId: MatchId;
  receipt: MatchCommandResult | null;
}

export interface MatchResultResponse {
  type: 'matchResult';
  matchId: MatchId;
  result: MatchTerminalProjection | null;
}

const PUBLIC_CARD_KEYS = ['battleCardId', 'printingId'] as const;
const CHARACTER_PROJECTION_KEYS = ['card', 'damage', 'addedAttributes', 'equipment'] as const;
const PLAYER_BOARD_KEYS = [
  'player',
  'deckCount',
  'hand',
  'trash',
  'apCount',
  'characters',
  'actorSlot',
  'skillsUsedThisTurn',
  'nextSkillCostDelta',
  'nextDrawDelta',
  'actorLockUntilTurn',
  'incomingDamageReduction',
  'chargedThisTurn',
] as const;
const PENDING_ATTACK_KEYS = [
  'skillPrintingId',
  'value',
  'targeting',
  'chosenSlot',
  'noGuard',
  'attackerSlot',
  'suppressRotate',
  'guard',
] as const;
const PLAYER_PROJECTION_KEYS = [
  'type',
  'projectionVersion',
  'matchId',
  'viewerSeat',
  'viewerPlayer',
  'revision',
  'viewerEventVersion',
  'eventSequence',
  'contentVersion',
  'formatVersionId',
  'turn',
  'activePlayer',
  'phase',
  'firstPlayer',
  'pendingAttack',
  'field',
  'players',
  'winner',
  'endReason',
  'terminal',
  'legalActions',
] as const;

const SPECTATOR_CARD_KEYS = ['printingId'] as const;
const SPECTATOR_CHARACTER_PROJECTION_KEYS = ['card', 'damage', 'addedAttributes', 'equipment'] as const;
const SPECTATOR_PLAYER_BOARD_KEYS = [
  'player',
  'deckCount',
  'hand',
  'trash',
  'apCount',
  'characters',
  'actorSlot',
  'skillsUsedThisTurn',
  'nextSkillCostDelta',
  'nextDrawDelta',
  'actorLockUntilTurn',
  'incomingDamageReduction',
  'chargedThisTurn',
] as const;
const SPECTATOR_PROJECTION_KEYS = [
  'type',
  'projectionVersion',
  'matchId',
  'revision',
  'viewerEventVersion',
  'eventSequence',
  'contentVersion',
  'formatVersionId',
  'turn',
  'activePlayer',
  'phase',
  'firstPlayer',
  'pendingAttack',
  'field',
  'players',
  'winner',
  'endReason',
  'terminal',
] as const;

function safeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value);
}

function projectionPlayer(value: unknown): value is MatchProjectionPlayerIndex {
  return value === 0 || value === 1;
}

function boundedProjectionString(value: unknown, maxLength = 128): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= maxLength;
}

function exactViewerEvent(
  value: Record<string, unknown>,
  type: MatchViewerEvent['type'],
  allowed: readonly string[],
  required = allowed,
): boolean {
  return value.type === type && exactKeys(value, ['type', ...allowed], ['type', ...required]);
}

/** raw engine eventを受け付けず、viewer allowlistのみをexact decodeする。 */
export function parseMatchViewerEvent(value: unknown): MatchViewerEvent | null {
  if (!plainObject(value) || typeof value.type !== 'string') return null;
  switch (value.type) {
    case 'battleStarted':
      return exactViewerEvent(value, value.type, ['firstPlayer']) &&
        projectionPlayer(value.firstPlayer)
        ? { type: value.type, firstPlayer: value.firstPlayer }
        : null;
    case 'bonusCharge':
      return exactViewerEvent(value, value.type, ['player', 'count']) &&
        projectionPlayer(value.player) && nonNegativeSafeInteger(value.count)
        ? { type: value.type, player: value.player, count: value.count }
        : null;
    case 'turnStarted':
      return exactViewerEvent(value, value.type, ['turn', 'player']) &&
        nonNegativeSafeInteger(value.turn) && projectionPlayer(value.player)
        ? { type: value.type, turn: value.turn, player: value.player }
        : null;
    case 'cardsDrawn':
    case 'cardsDiscarded':
    case 'cardsMilled':
    case 'apDiscarded':
    case 'trashReturnedToDeck':
      return exactViewerEvent(value, value.type, ['player', 'count']) &&
        projectionPlayer(value.player) && nonNegativeSafeInteger(value.count)
        ? { type: value.type, player: value.player, count: value.count }
        : null;
    case 'cardsCharged':
      return exactViewerEvent(value, value.type, ['player', 'source', 'count']) &&
        projectionPlayer(value.player) &&
        (value.source === 'hand' || value.source === 'deck' || value.source === 'trash' ||
          value.source === 'allHand') &&
        nonNegativeSafeInteger(value.count)
        ? {
            type: value.type,
            player: value.player,
            source: value.source,
            count: value.count,
          }
        : null;
    case 'skillPlayed':
    case 'cardCastFromDeck':
    case 'equipmentDestroyed':
      return exactViewerEvent(value, value.type, ['player', 'characterSlot', 'printingId']) &&
        projectionPlayer(value.player) &&
        nonNegativeSafeInteger(value.characterSlot) &&
        boundedProjectionString(value.printingId)
        ? {
            type: value.type,
            player: value.player,
            characterSlot: value.characterSlot,
            printingId: value.printingId,
          }
        : null;
    case 'characterPlayed':
      return exactViewerEvent(value, value.type, ['player', 'printingId']) &&
        projectionPlayer(value.player) && boundedProjectionString(value.printingId)
        ? { type: value.type, player: value.player, printingId: value.printingId }
        : null;
    case 'attackDeclared':
      return exactViewerEvent(
        value,
        value.type,
        ['player', 'characterSlot', 'printingId', 'value', 'noGuard'],
      ) &&
        projectionPlayer(value.player) &&
        nonNegativeSafeInteger(value.characterSlot) &&
        boundedProjectionString(value.printingId) &&
        nonNegativeSafeInteger(value.value) &&
        typeof value.noGuard === 'boolean'
        ? {
            type: value.type,
            player: value.player,
            characterSlot: value.characterSlot,
            printingId: value.printingId,
            value: value.value,
            noGuard: value.noGuard,
          }
        : null;
    case 'guardPlayed':
      return exactViewerEvent(
        value,
        value.type,
        ['player', 'characterSlot', 'printingId', 'before', 'after'],
      ) &&
        projectionPlayer(value.player) &&
        nonNegativeSafeInteger(value.characterSlot) &&
        boundedProjectionString(value.printingId) &&
        nonNegativeSafeInteger(value.before) &&
        nonNegativeSafeInteger(value.after)
        ? {
            type: value.type,
            player: value.player,
            characterSlot: value.characterSlot,
            printingId: value.printingId,
            before: value.before,
            after: value.after,
          }
        : null;
    case 'equipmentPlayed': {
      if (
        !exactViewerEvent(
          value,
          value.type,
          ['player', 'characterSlot', 'printingId', 'removedPrintingId'],
          ['player', 'characterSlot', 'printingId'],
        ) ||
        !projectionPlayer(value.player) ||
        !nonNegativeSafeInteger(value.characterSlot) ||
        !boundedProjectionString(value.printingId) ||
        (Object.hasOwn(value, 'removedPrintingId') &&
          !boundedProjectionString(value.removedPrintingId))
      ) {
        return null;
      }
      return {
        type: value.type,
        player: value.player,
        characterSlot: value.characterSlot,
        printingId: value.printingId,
        ...(Object.hasOwn(value, 'removedPrintingId')
          ? { removedPrintingId: value.removedPrintingId as string }
          : {}),
      };
    }
    case 'fieldPlayed': {
      if (
        !exactViewerEvent(
          value,
          value.type,
          ['player', 'printingId', 'replacedPrintingId'],
          ['player', 'printingId'],
        ) ||
        !projectionPlayer(value.player) ||
        !boundedProjectionString(value.printingId) ||
        (Object.hasOwn(value, 'replacedPrintingId') &&
          !boundedProjectionString(value.replacedPrintingId))
      ) {
        return null;
      }
      return {
        type: value.type,
        player: value.player,
        printingId: value.printingId,
        ...(Object.hasOwn(value, 'replacedPrintingId')
          ? { replacedPrintingId: value.replacedPrintingId as string }
          : {}),
      };
    }
    case 'powerChanged':
      return exactViewerEvent(
        value,
        value.type,
        ['player', 'characterSlot', 'amount', 'total'],
      ) &&
        projectionPlayer(value.player) &&
        nonNegativeSafeInteger(value.characterSlot) &&
        safeInteger(value.amount) && safeInteger(value.total)
        ? {
            type: value.type,
            player: value.player,
            characterSlot: value.characterSlot,
            amount: value.amount,
            total: value.total,
          }
        : null;
    case 'guardBoosted':
      return exactViewerEvent(value, value.type, ['player', 'amount', 'remaining']) &&
        projectionPlayer(value.player) &&
        safeInteger(value.amount) && nonNegativeSafeInteger(value.remaining)
        ? {
            type: value.type,
            player: value.player,
            amount: value.amount,
            remaining: value.remaining,
          }
        : null;
    case 'damageTaken': {
      if (
        !exactViewerEvent(
          value,
          value.type,
          ['player', 'characterSlot', 'amount', 'hpLeft', 'sourcePrintingId'],
          ['player', 'characterSlot', 'amount', 'hpLeft'],
        ) ||
        !projectionPlayer(value.player) ||
        !nonNegativeSafeInteger(value.characterSlot) ||
        !nonNegativeSafeInteger(value.amount) ||
        !nonNegativeSafeInteger(value.hpLeft) ||
        (Object.hasOwn(value, 'sourcePrintingId') &&
          !boundedProjectionString(value.sourcePrintingId))
      ) {
        return null;
      }
      return {
        type: value.type,
        player: value.player,
        characterSlot: value.characterSlot,
        amount: value.amount,
        hpLeft: value.hpLeft,
        ...(Object.hasOwn(value, 'sourcePrintingId')
          ? { sourcePrintingId: value.sourcePrintingId as string }
          : {}),
      };
    }
    case 'standbyImmune':
    case 'characterKnockedOut':
      return exactViewerEvent(value, value.type, ['player', 'characterSlot']) &&
        projectionPlayer(value.player) && nonNegativeSafeInteger(value.characterSlot)
        ? { type: value.type, player: value.player, characterSlot: value.characterSlot }
        : null;
    case 'healed':
      return exactViewerEvent(value, value.type, ['player', 'characterSlot', 'amount']) &&
        projectionPlayer(value.player) &&
        nonNegativeSafeInteger(value.characterSlot) && nonNegativeSafeInteger(value.amount)
        ? {
            type: value.type,
            player: value.player,
            characterSlot: value.characterSlot,
            amount: value.amount,
          }
        : null;
    case 'characterRevived':
      return exactViewerEvent(value, value.type, ['player', 'characterSlot', 'hp']) &&
        projectionPlayer(value.player) &&
        nonNegativeSafeInteger(value.characterSlot) && nonNegativeSafeInteger(value.hp)
        ? {
            type: value.type,
            player: value.player,
            characterSlot: value.characterSlot,
            hp: value.hp,
          }
        : null;
    case 'actorChanged':
      return exactViewerEvent(value, value.type, ['player', 'characterSlot', 'forced']) &&
        projectionPlayer(value.player) &&
        nonNegativeSafeInteger(value.characterSlot) && typeof value.forced === 'boolean'
        ? {
            type: value.type,
            player: value.player,
            characterSlot: value.characterSlot,
            forced: value.forced,
          }
        : null;
    case 'actorLocked':
      return exactViewerEvent(value, value.type, ['player', 'untilTurn']) &&
        projectionPlayer(value.player) && nonNegativeSafeInteger(value.untilTurn)
        ? { type: value.type, player: value.player, untilTurn: value.untilTurn }
        : null;
    case 'actorUnlocked':
    case 'actorLockBlocked':
    case 'deckOut':
      return exactViewerEvent(value, value.type, ['player']) && projectionPlayer(value.player)
        ? { type: value.type, player: value.player }
        : null;
    case 'matchEnded': {
      if (!exactViewerEvent(value, value.type, ['result'])) return null;
      const result = parseMatchTerminalProjection(value.result);
      return result ? { type: value.type, result } : null;
    }
    default:
      return null;
  }
}

export function parseMatchViewerEventBatch(value: unknown): MatchViewerEventBatch | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, ['sequence', 'events'], ['sequence', 'events']) ||
    !nonNegativeSafeInteger(value.sequence) ||
    value.sequence < 1 ||
    !Array.isArray(value.events) ||
    value.events.length > 256
  ) {
    return null;
  }
  const events: MatchViewerEvent[] = [];
  for (const raw of value.events) {
    const event = parseMatchViewerEvent(raw);
    if (!event) return null;
    events.push(event);
  }
  return { sequence: value.sequence, events };
}

export function parseMatchViewerSync(value: unknown): MatchViewerSync | null {
  if (!plainObject(value) || value.type !== 'matchViewerSync') return null;
  if (value.mode === 'snapshot') {
    if (
      !exactKeys(
        value,
        ['type', 'mode', 'reason', 'eventSequence'],
        ['type', 'mode', 'reason', 'eventSequence'],
      ) ||
      !['initial', 'cursor_gap', 'cursor_ahead', 'delta_too_large'].includes(
        String(value.reason),
      ) ||
      !nonNegativeSafeInteger(value.eventSequence)
    ) {
      return null;
    }
    return {
      type: 'matchViewerSync',
      mode: 'snapshot',
      reason: value.reason as MatchViewerSnapshotReason,
      eventSequence: value.eventSequence,
    };
  }
  if (
    value.mode !== 'delta' ||
    !exactKeys(
      value,
      ['type', 'mode', 'afterEventSequence', 'batches'],
      ['type', 'mode', 'afterEventSequence', 'batches'],
    ) ||
    !nonNegativeSafeInteger(value.afterEventSequence) ||
    !Array.isArray(value.batches) ||
    value.batches.length > MAX_MATCH_VIEWER_DELTA_BATCHES
  ) {
    return null;
  }
  const batches: MatchViewerEventBatch[] = [];
  let expectedSequence = value.afterEventSequence + 1;
  for (const raw of value.batches) {
    const batch = parseMatchViewerEventBatch(raw);
    if (!batch || !Number.isSafeInteger(expectedSequence) || batch.sequence !== expectedSequence) {
      return null;
    }
    batches.push(batch);
    expectedSequence += 1;
  }
  return {
    type: 'matchViewerSync',
    mode: 'delta',
    afterEventSequence: value.afterEventSequence,
    batches,
  };
}

function parsePublicCardProjection(value: unknown): MatchPublicCardProjection | null {
  if (!plainObject(value) || !exactKeys(value, PUBLIC_CARD_KEYS, PUBLIC_CARD_KEYS)) return null;
  const battleCardId = parseBattleCardId(value.battleCardId);
  return battleCardId && boundedProjectionString(value.printingId)
    ? { battleCardId, printingId: value.printingId }
    : null;
}

function parsePublicCardList(value: unknown, maxLength = 128): MatchPublicCardProjection[] | null {
  if (!Array.isArray(value) || value.length > maxLength) return null;
  const cards: MatchPublicCardProjection[] = [];
  for (const raw of value) {
    const card = parsePublicCardProjection(raw);
    if (!card) return null;
    cards.push(card);
  }
  return cards;
}

function parseProjectionStringList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 32) return null;
  const strings: string[] = [];
  for (const item of value) {
    if (!boundedProjectionString(item, 64)) return null;
    strings.push(item);
  }
  return strings;
}

function parseCharacterProjection(value: unknown): MatchCharacterProjection | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, CHARACTER_PROJECTION_KEYS, CHARACTER_PROJECTION_KEYS) ||
    !nonNegativeSafeInteger(value.damage)
  ) {
    return null;
  }
  const card = parsePublicCardProjection(value.card);
  const addedAttributes = parseProjectionStringList(value.addedAttributes);
  const equipment = value.equipment === null ? null : parsePublicCardProjection(value.equipment);
  return card && addedAttributes && (value.equipment === null || equipment)
    ? { card, damage: value.damage, addedAttributes, equipment }
    : null;
}

function parseHandProjection(
  value: unknown,
  privateForViewer: boolean,
): MatchPrivateHandProjection | MatchHiddenHandProjection | null {
  if (!plainObject(value)) return null;
  if (privateForViewer) {
    if (!exactKeys(value, ['visibility', 'cards'], ['visibility', 'cards'])) return null;
    const cards = parsePublicCardList(value.cards, 64);
    return value.visibility === 'private' && cards ? { visibility: 'private', cards } : null;
  }
  return exactKeys(value, ['visibility', 'count'], ['visibility', 'count']) &&
    value.visibility === 'hidden' &&
    nonNegativeSafeInteger(value.count)
    ? { visibility: 'hidden', count: value.count }
    : null;
}

function parsePlayerBoardProjection(
  value: unknown,
  expectedPlayer: MatchProjectionPlayerIndex,
  viewerPlayer: MatchProjectionPlayerIndex,
): MatchPlayerBoardProjection | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, PLAYER_BOARD_KEYS, PLAYER_BOARD_KEYS) ||
    value.player !== expectedPlayer ||
    !nonNegativeSafeInteger(value.deckCount) ||
    !nonNegativeSafeInteger(value.apCount) ||
    !nonNegativeSafeInteger(value.actorSlot) ||
    !nonNegativeSafeInteger(value.skillsUsedThisTurn) ||
    !safeInteger(value.nextSkillCostDelta) ||
    !safeInteger(value.nextDrawDelta) ||
    !nonNegativeSafeInteger(value.actorLockUntilTurn) ||
    !nonNegativeSafeInteger(value.chargedThisTurn) ||
    !Array.isArray(value.characters) ||
    value.characters.length > 4
  ) {
    return null;
  }
  const hand = parseHandProjection(value.hand, expectedPlayer === viewerPlayer);
  const trash = parsePublicCardList(value.trash);
  if (!hand || !trash) return null;
  const characters: MatchCharacterProjection[] = [];
  for (const raw of value.characters) {
    const character = parseCharacterProjection(raw);
    if (!character) return null;
    characters.push(character);
  }
  let incomingDamageReduction: MatchPlayerBoardProjection['incomingDamageReduction'] = null;
  if (value.incomingDamageReduction !== null) {
    if (
      !plainObject(value.incomingDamageReduction) ||
      !exactKeys(
        value.incomingDamageReduction,
        ['value', 'untilTurn'],
        ['value', 'untilTurn'],
      ) ||
      !nonNegativeSafeInteger(value.incomingDamageReduction.value) ||
      !nonNegativeSafeInteger(value.incomingDamageReduction.untilTurn)
    ) {
      return null;
    }
    incomingDamageReduction = {
      value: value.incomingDamageReduction.value,
      untilTurn: value.incomingDamageReduction.untilTurn,
    };
  }
  return {
    player: expectedPlayer,
    deckCount: value.deckCount,
    hand,
    trash,
    apCount: value.apCount,
    characters,
    actorSlot: value.actorSlot,
    skillsUsedThisTurn: value.skillsUsedThisTurn,
    nextSkillCostDelta: value.nextSkillCostDelta,
    nextDrawDelta: value.nextDrawDelta,
    actorLockUntilTurn: value.actorLockUntilTurn,
    incomingDamageReduction,
    chargedThisTurn: value.chargedThisTurn,
  };
}

function parsePendingAttackProjection(value: unknown): MatchPendingAttackProjection | null {
  if (
    !plainObject(value) ||
    !exactKeys(
      value,
      PENDING_ATTACK_KEYS,
      PENDING_ATTACK_KEYS.filter((key) => key !== 'chosenSlot'),
    ) ||
    !boundedProjectionString(value.skillPrintingId) ||
    !safeInteger(value.value) ||
    !['actor', 'all', 'standby', 'choose'].includes(String(value.targeting)) ||
    (Object.hasOwn(value, 'chosenSlot') && !nonNegativeSafeInteger(value.chosenSlot)) ||
    typeof value.noGuard !== 'boolean' ||
    !nonNegativeSafeInteger(value.attackerSlot) ||
    typeof value.suppressRotate !== 'boolean'
  ) {
    return null;
  }
  let guard: MatchPendingAttackProjection['guard'] = null;
  if (value.guard !== null) {
    if (
      !plainObject(value.guard) ||
      !exactKeys(value.guard, ['characterSlot', 'value'], ['characterSlot', 'value']) ||
      !nonNegativeSafeInteger(value.guard.characterSlot) ||
      !nonNegativeSafeInteger(value.guard.value)
    ) {
      return null;
    }
    guard = { characterSlot: value.guard.characterSlot, value: value.guard.value };
  }
  return {
    skillPrintingId: value.skillPrintingId,
    value: value.value,
    targeting: value.targeting as MatchPendingAttackProjection['targeting'],
    ...(Object.hasOwn(value, 'chosenSlot') ? { chosenSlot: value.chosenSlot as number } : {}),
    noGuard: value.noGuard,
    attackerSlot: value.attackerSlot,
    suppressRotate: value.suppressRotate,
    guard,
  };
}

export function parseMatchTerminalProjection(value: unknown): MatchTerminalProjection | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, ['state', 'winner', 'reason'], ['state', 'winner', 'reason'])
  ) {
    return null;
  }
  if (
    value.state === 'finished' &&
    (value.winner === null || projectionPlayer(value.winner)) &&
    (value.reason === 'wipeout' || value.reason === 'deckout' || value.reason === 'turnLimit')
  ) {
    return { state: 'finished', winner: value.winner, reason: value.reason };
  }
  if (
    value.state === 'cancelled' &&
    value.winner === null &&
    (value.reason === 'server_cancelled' || value.reason === 'start_failed')
  ) {
    return { state: 'cancelled', winner: null, reason: value.reason };
  }
  return value.state === 'abandoned' &&
    projectionPlayer(value.winner) &&
    (value.reason === 'player_abandoned' || value.reason === 'timeout')
    ? { state: 'abandoned', winner: value.winner, reason: value.reason }
    : null;
}

/** browserが受け取るplayer projection用のnested exact decoder。 */
export function parseMatchPlayerProjection(value: unknown): MatchPlayerProjection | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, PLAYER_PROJECTION_KEYS, PLAYER_PROJECTION_KEYS) ||
    value.type !== 'matchPlayerProjection' ||
    value.projectionVersion !== MATCH_PLAYER_PROJECTION_VERSION ||
    value.viewerEventVersion !== MATCH_VIEWER_EVENT_VERSION ||
    (value.viewerSeat !== 'player-1' && value.viewerSeat !== 'player-2') ||
    !projectionPlayer(value.viewerPlayer) ||
    (value.viewerSeat === 'player-1' ? value.viewerPlayer !== 0 : value.viewerPlayer !== 1) ||
    !nonNegativeSafeInteger(value.eventSequence) ||
    !boundedProjectionString(value.contentVersion) ||
    !boundedProjectionString(value.formatVersionId) ||
    !nonNegativeSafeInteger(value.turn) ||
    !projectionPlayer(value.activePlayer) ||
    !['choice', 'play', 'guard', 'charge', 'finished'].includes(String(value.phase)) ||
    !projectionPlayer(value.firstPlayer) ||
    (value.winner !== null && !projectionPlayer(value.winner)) ||
    ![null, 'wipeout', 'deckout', 'turnLimit'].includes(value.endReason as null | string) ||
    !Array.isArray(value.players) ||
    value.players.length !== 2 ||
    !Array.isArray(value.legalActions) ||
    value.legalActions.length > 128
  ) {
    return null;
  }
  const matchId = parseMatchId(value.matchId);
  const revision = parseMatchRevision(value.revision);
  const first = parsePlayerBoardProjection(value.players[0], 0, value.viewerPlayer);
  const second = parsePlayerBoardProjection(value.players[1], 1, value.viewerPlayer);
  const pendingAttack = value.pendingAttack === null
    ? null
    : parsePendingAttackProjection(value.pendingAttack);
  let field: MatchFieldProjection | null = null;
  if (value.field !== null) {
    if (
      !plainObject(value.field) ||
      !exactKeys(value.field, ['battleCardId', 'printingId', 'owner'], ['battleCardId', 'printingId', 'owner']) ||
      !projectionPlayer(value.field.owner)
    ) {
      return null;
    }
    const battleCardId = parseBattleCardId(value.field.battleCardId);
    if (!battleCardId || !boundedProjectionString(value.field.printingId)) return null;
    field = {
      battleCardId,
      printingId: value.field.printingId,
      owner: value.field.owner,
    };
  }
  const terminal = value.terminal === null ? null : parseMatchTerminalProjection(value.terminal);
  const actingPlayer = value.phase === 'guard' ? 1 - value.activePlayer : value.activePlayer;
  if (
    !matchId ||
    revision === null ||
    !first ||
    !second ||
    (value.pendingAttack !== null && !pendingAttack) ||
    (value.terminal !== null && !terminal) ||
    (terminal !== null && value.legalActions.length !== 0) ||
    (terminal === null && (value.winner !== null || value.endReason !== null)) ||
    (terminal?.state === 'finished' &&
      (value.phase !== 'finished' ||
        value.winner !== terminal.winner ||
        value.endReason !== terminal.reason)) ||
    (terminal !== null &&
      terminal.state !== 'finished' &&
      (value.phase === 'finished' || value.winner !== null || value.endReason !== null)) ||
    (terminal === null && value.phase === 'finished') ||
    (value.legalActions.length > 0 && value.viewerPlayer !== actingPlayer)
  ) {
    return null;
  }
  const legalActions: MatchAction[] = [];
  const ownHand = value.viewerPlayer === 0 ? first.hand : second.hand;
  if (ownHand.visibility !== 'private') return null;
  const ownHandIds = new Set(ownHand.cards.map((card) => card.battleCardId));
  for (const raw of value.legalActions) {
    const action = parseMatchAction(raw);
    if (!action || ('battleCardId' in action && !ownHandIds.has(action.battleCardId))) return null;
    legalActions.push(action);
  }
  return {
    type: 'matchPlayerProjection',
    projectionVersion: MATCH_PLAYER_PROJECTION_VERSION,
    matchId,
    viewerSeat: value.viewerSeat,
    viewerPlayer: value.viewerPlayer,
    revision,
    viewerEventVersion: MATCH_VIEWER_EVENT_VERSION,
    eventSequence: value.eventSequence,
    contentVersion: value.contentVersion,
    formatVersionId: value.formatVersionId,
    turn: value.turn,
    activePlayer: value.activePlayer,
    phase: value.phase as MatchProjectionPhase,
    firstPlayer: value.firstPlayer,
    pendingAttack,
    field,
    players: [first, second],
    winner: value.winner,
    endReason: value.endReason as MatchPlayerProjection['endReason'],
    terminal,
    legalActions,
  };
}

function parseSpectatorCardProjection(value: unknown): MatchSpectatorCardProjection | null {
  if (!plainObject(value) || !exactKeys(value, SPECTATOR_CARD_KEYS, SPECTATOR_CARD_KEYS)) return null;
  return boundedProjectionString(value.printingId) ? { printingId: value.printingId } : null;
}

function parseSpectatorCardList(
  value: unknown,
  maxLength = 128,
): MatchSpectatorCardProjection[] | null {
  if (!Array.isArray(value) || value.length > maxLength) return null;
  const cards: MatchSpectatorCardProjection[] = [];
  for (const raw of value) {
    const card = parseSpectatorCardProjection(raw);
    if (!card) return null;
    cards.push(card);
  }
  return cards;
}

function parseSpectatorCharacterProjection(value: unknown): MatchSpectatorCharacterProjection | null {
  if (
    !plainObject(value) ||
    !exactKeys(
      value,
      SPECTATOR_CHARACTER_PROJECTION_KEYS,
      SPECTATOR_CHARACTER_PROJECTION_KEYS,
    ) ||
    !nonNegativeSafeInteger(value.damage)
  ) {
    return null;
  }
  const card = parseSpectatorCardProjection(value.card);
  const addedAttributes = parseProjectionStringList(value.addedAttributes);
  const equipment = value.equipment === null ? null : parseSpectatorCardProjection(value.equipment);
  return card && addedAttributes && (value.equipment === null || equipment)
    ? { card, damage: value.damage, addedAttributes, equipment }
    : null;
}

/** 観戦者のhandは常にhidden固定。player projectionのMatchHiddenHandProjectionをそのまま使う。 */
function parseSpectatorHandProjection(value: unknown): MatchHiddenHandProjection | null {
  return plainObject(value) &&
    exactKeys(value, ['visibility', 'count'], ['visibility', 'count']) &&
    value.visibility === 'hidden' &&
    nonNegativeSafeInteger(value.count)
    ? { visibility: 'hidden', count: value.count }
    : null;
}

function parseSpectatorPlayerBoardProjection(
  value: unknown,
  expectedPlayer: MatchProjectionPlayerIndex,
): MatchSpectatorPlayerBoardProjection | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, SPECTATOR_PLAYER_BOARD_KEYS, SPECTATOR_PLAYER_BOARD_KEYS) ||
    value.player !== expectedPlayer ||
    !nonNegativeSafeInteger(value.deckCount) ||
    !nonNegativeSafeInteger(value.apCount) ||
    !nonNegativeSafeInteger(value.actorSlot) ||
    !nonNegativeSafeInteger(value.skillsUsedThisTurn) ||
    !safeInteger(value.nextSkillCostDelta) ||
    !safeInteger(value.nextDrawDelta) ||
    !nonNegativeSafeInteger(value.actorLockUntilTurn) ||
    !nonNegativeSafeInteger(value.chargedThisTurn) ||
    !Array.isArray(value.characters) ||
    value.characters.length > 4
  ) {
    return null;
  }
  const hand = parseSpectatorHandProjection(value.hand);
  const trash = parseSpectatorCardList(value.trash);
  if (!hand || !trash) return null;
  const characters: MatchSpectatorCharacterProjection[] = [];
  for (const raw of value.characters) {
    const character = parseSpectatorCharacterProjection(raw);
    if (!character) return null;
    characters.push(character);
  }
  let incomingDamageReduction: MatchSpectatorPlayerBoardProjection['incomingDamageReduction'] = null;
  if (value.incomingDamageReduction !== null) {
    if (
      !plainObject(value.incomingDamageReduction) ||
      !exactKeys(
        value.incomingDamageReduction,
        ['value', 'untilTurn'],
        ['value', 'untilTurn'],
      ) ||
      !nonNegativeSafeInteger(value.incomingDamageReduction.value) ||
      !nonNegativeSafeInteger(value.incomingDamageReduction.untilTurn)
    ) {
      return null;
    }
    incomingDamageReduction = {
      value: value.incomingDamageReduction.value,
      untilTurn: value.incomingDamageReduction.untilTurn,
    };
  }
  return {
    player: expectedPlayer,
    deckCount: value.deckCount,
    hand,
    trash,
    apCount: value.apCount,
    characters,
    actorSlot: value.actorSlot,
    skillsUsedThisTurn: value.skillsUsedThisTurn,
    nextSkillCostDelta: value.nextSkillCostDelta,
    nextDrawDelta: value.nextDrawDelta,
    actorLockUntilTurn: value.actorLockUntilTurn,
    incomingDamageReduction,
    chargedThisTurn: value.chargedThisTurn,
  };
}

/**
 * browserが受け取る観戦者projection用のnested exact decoder。
 * player版と違いviewerSeat/viewerPlayer/legalActionsを持たない（観戦者は操作しない）。
 */
export function parseMatchSpectatorProjection(value: unknown): MatchSpectatorProjection | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, SPECTATOR_PROJECTION_KEYS, SPECTATOR_PROJECTION_KEYS) ||
    value.type !== 'matchSpectatorProjection' ||
    value.projectionVersion !== MATCH_SPECTATOR_PROJECTION_VERSION ||
    value.viewerEventVersion !== MATCH_VIEWER_EVENT_VERSION ||
    !nonNegativeSafeInteger(value.eventSequence) ||
    !boundedProjectionString(value.contentVersion) ||
    !boundedProjectionString(value.formatVersionId) ||
    !nonNegativeSafeInteger(value.turn) ||
    !projectionPlayer(value.activePlayer) ||
    !['choice', 'play', 'guard', 'charge', 'finished'].includes(String(value.phase)) ||
    !projectionPlayer(value.firstPlayer) ||
    (value.winner !== null && !projectionPlayer(value.winner)) ||
    ![null, 'wipeout', 'deckout', 'turnLimit'].includes(value.endReason as null | string) ||
    !Array.isArray(value.players) ||
    value.players.length !== 2
  ) {
    return null;
  }
  const matchId = parseMatchId(value.matchId);
  const revision = parseMatchRevision(value.revision);
  const first = parseSpectatorPlayerBoardProjection(value.players[0], 0);
  const second = parseSpectatorPlayerBoardProjection(value.players[1], 1);
  const pendingAttack = value.pendingAttack === null
    ? null
    : parsePendingAttackProjection(value.pendingAttack);
  let field: MatchSpectatorFieldProjection | null = null;
  if (value.field !== null) {
    if (
      !plainObject(value.field) ||
      !exactKeys(value.field, ['printingId', 'owner'], ['printingId', 'owner']) ||
      !projectionPlayer(value.field.owner) ||
      !boundedProjectionString(value.field.printingId)
    ) {
      return null;
    }
    field = { printingId: value.field.printingId, owner: value.field.owner };
  }
  const terminal = value.terminal === null ? null : parseMatchTerminalProjection(value.terminal);
  if (
    !matchId ||
    revision === null ||
    !first ||
    !second ||
    (value.pendingAttack !== null && !pendingAttack) ||
    (value.terminal !== null && !terminal) ||
    (terminal === null && (value.winner !== null || value.endReason !== null)) ||
    (terminal?.state === 'finished' &&
      (value.phase !== 'finished' ||
        value.winner !== terminal.winner ||
        value.endReason !== terminal.reason)) ||
    (terminal !== null &&
      terminal.state !== 'finished' &&
      (value.phase === 'finished' || value.winner !== null || value.endReason !== null)) ||
    (terminal === null && value.phase === 'finished')
  ) {
    return null;
  }
  return {
    type: 'matchSpectatorProjection',
    projectionVersion: MATCH_SPECTATOR_PROJECTION_VERSION,
    matchId,
    revision,
    viewerEventVersion: MATCH_VIEWER_EVENT_VERSION,
    eventSequence: value.eventSequence,
    contentVersion: value.contentVersion,
    formatVersionId: value.formatVersionId,
    turn: value.turn,
    activePlayer: value.activePlayer,
    phase: value.phase as MatchProjectionPhase,
    firstPlayer: value.firstPlayer,
    pendingAttack,
    field,
    players: [first, second],
    winner: value.winner,
    endReason: value.endReason as MatchSpectatorProjection['endReason'],
    terminal,
  };
}

/** action schema前のdomain拒否もreceiptへ固定できるようcandidateまでをdecodeする。 */
export function parseMatchCommandClientFrame(value: unknown): MatchCommandClientFrame | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, ['type', 'command'], ['type', 'command']) ||
    value.type !== 'matchCommand'
  ) {
    return null;
  }
  const command = parseMatchCommandCandidate(value.command);
  return command ? { type: 'matchCommand', command } : null;
}

function syncMatchesProjection(sync: MatchViewerSync, projection: MatchPlayerProjection): boolean {
  if (sync.mode === 'snapshot') return sync.eventSequence === projection.eventSequence;
  const lastSequence = sync.batches.length === 0
    ? sync.afterEventSequence
    : sync.batches[sync.batches.length - 1]!.sequence;
  return lastSequence === projection.eventSequence;
}

export function parseMatchServerFrame(value: unknown): MatchServerFrame | null {
  if (!plainObject(value) || typeof value.type !== 'string') return null;
  if (value.type === 'matchProjection') {
    if (!exactKeys(value, ['type', 'projection', 'sync'], ['type', 'projection', 'sync'])) {
      return null;
    }
    const projection = parseMatchPlayerProjection(value.projection);
    const sync = parseMatchViewerSync(value.sync);
    return projection && sync && syncMatchesProjection(sync, projection)
      ? { type: 'matchProjection', projection, sync }
      : null;
  }
  if (
    value.type !== 'matchCommandUpdate' ||
    !exactKeys(
      value,
      ['type', 'receipt', 'projection', 'sync'],
      ['type', 'receipt', 'projection', 'sync'],
    )
  ) {
    return null;
  }
  const receipt = parseMatchCommandResult(value.receipt);
  const projection = parseMatchPlayerProjection(value.projection);
  const sync = parseMatchViewerSync(value.sync);
  if (
    !receipt ||
    !projection ||
    !sync ||
    receipt.matchId !== projection.matchId ||
    !syncMatchesProjection(sync, projection)
  ) {
    return null;
  }
  const receiptRevision = receipt.state === 'accepted'
    ? receipt.revision
    : receipt.errorCode === 'MATCH_COMMAND_ID_CONFLICT'
      ? receipt.originalRevision
      : receipt.revision;
  return receiptRevision <= projection.revision
    ? { type: 'matchCommandUpdate', receipt, projection, sync }
    : null;
}

export function parseActiveMatchResponse(value: unknown): ActiveMatchResponse | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, ['type', 'match'], ['type', 'match']) ||
    value.type !== 'activeMatch'
  ) {
    return null;
  }
  if (value.match === null) return { type: 'activeMatch', match: null };
  if (
    !plainObject(value.match) ||
    !exactKeys(
      value.match,
      ['kind', 'matchId', 'seat', 'state'],
      ['kind', 'matchId', 'seat', 'state'],
    ) ||
    value.match.kind !== 'npc' ||
    value.match.seat !== 'player-1' ||
    (value.match.state !== 'provisioning' &&
      value.match.state !== 'active' &&
      value.match.state !== 'terminal')
  ) {
    return null;
  }
  const matchId = parseMatchId(value.match.matchId);
  return matchId
    ? {
        type: 'activeMatch',
        match: {
          kind: 'npc',
          matchId,
          seat: 'player-1',
          state: value.match.state,
        },
      }
    : null;
}

function canonicalIsoInstant(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  ) {
    return false;
  }
  try {
    return new Date(value).toISOString() === value;
  } catch {
    return false;
  }
}

/** POST /matches/:id/seat-token のsecret-bearing responseをexact decodeする。 */
export function parseMatchSeatTokenResponse(value: unknown): MatchSeatTokenResponse | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, ['seatToken', 'expiresAt'], ['seatToken', 'expiresAt'])
  ) {
    return null;
  }
  const seatToken = parseMatchSeatToken(value.seatToken);
  return seatToken && canonicalIsoInstant(value.expiresAt)
    ? { seatToken, expiresAt: value.expiresAt }
    : null;
}

export function parseMatchReceiptResponse(value: unknown): MatchReceiptResponse | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, ['type', 'matchId', 'receipt'], ['type', 'matchId', 'receipt']) ||
    value.type !== 'matchReceipt'
  ) {
    return null;
  }
  const matchId = parseMatchId(value.matchId);
  if (!matchId) return null;
  if (value.receipt === null) return { type: 'matchReceipt', matchId, receipt: null };
  const receipt = parseMatchCommandResult(value.receipt);
  return receipt && receipt.matchId === matchId
    ? { type: 'matchReceipt', matchId, receipt }
    : null;
}

export function parseMatchResultResponse(value: unknown): MatchResultResponse | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, ['type', 'matchId', 'result'], ['type', 'matchId', 'result']) ||
    value.type !== 'matchResult'
  ) {
    return null;
  }
  const matchId = parseMatchId(value.matchId);
  if (!matchId) return null;
  if (value.result === null) return { type: 'matchResult', matchId, result: null };
  const result = parseMatchTerminalProjection(value.result);
  return result ? { type: 'matchResult', matchId, result } : null;
}

/**
 * OLG-300: 招待ルーム（G3 PvP）。招待URL/6文字codeで非公開卓を作り、host/guestの2人が
 * joinしReadyし合ったら試合開始用のmatchId/seedを予約する。room自体の状態遷移だけを扱い、
 * 対戦本体（MatchDO、OLG-301）とは別境界にする。
 */
export type RoomSeatId = 'host' | 'guest';

declare const roomCodeBrand: unique symbol;
export type RoomCode = string & { readonly [roomCodeBrand]: true };

/** 読み上げ・手書きの誤読を避けるため I/L/O/0/1 を除いた31文字（scripts/invites.mjsと同じ文字種）。 */
export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const ROOM_CODE_LENGTH = 6;
export const ROOM_CODE_PATTERN = new RegExp(`^[${ROOM_CODE_ALPHABET}]{${ROOM_CODE_LENGTH}}$`);

export function parseRoomCode(value: unknown): RoomCode | null {
  return typeof value === 'string' && ROOM_CODE_PATTERN.test(value) ? (value as RoomCode) : null;
}

export const ROOM_STATES = [
  'waiting_for_guest',
  'waiting_for_ready',
  'starting',
  'expired',
] as const;
export type RoomState = (typeof ROOM_STATES)[number];

export interface RoomDescriptor {
  code: RoomCode;
  state: RoomState;
  hostReady: boolean;
  guestReady: boolean;
  /** state==='starting'の時だけ埋まる。MatchDOはこのIDでPvP対戦を開始する（OLG-301）。 */
  matchId: MatchId | null;
}

export interface RoomResponse {
  type: 'room';
  viewerSeat: RoomSeatId;
  room: RoomDescriptor;
}

const ROOM_DESCRIPTOR_KEYS = ['code', 'state', 'hostReady', 'guestReady', 'matchId'] as const;

function parseRoomDescriptor(value: unknown): RoomDescriptor | null {
  if (!plainObject(value) || !exactKeys(value, ROOM_DESCRIPTOR_KEYS, ROOM_DESCRIPTOR_KEYS)) {
    return null;
  }
  const code = parseRoomCode(value.code);
  if (
    !code ||
    typeof value.state !== 'string' ||
    !(ROOM_STATES as readonly string[]).includes(value.state) ||
    typeof value.hostReady !== 'boolean' ||
    typeof value.guestReady !== 'boolean'
  ) {
    return null;
  }
  const state = value.state as RoomState;
  if (state === 'starting') {
    const matchId = parseMatchId(value.matchId);
    return matchId
      ? { code, state, hostReady: value.hostReady, guestReady: value.guestReady, matchId }
      : null;
  }
  return value.matchId === null
    ? { code, state, hostReady: value.hostReady, guestReady: value.guestReady, matchId: null }
    : null;
}

export function parseRoomResponse(value: unknown): RoomResponse | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, ['type', 'viewerSeat', 'room'], ['type', 'viewerSeat', 'room']) ||
    value.type !== 'room' ||
    (value.viewerSeat !== 'host' && value.viewerSeat !== 'guest')
  ) {
    return null;
  }
  const room = parseRoomDescriptor(value.room);
  return room ? { type: 'room', viewerSeat: value.viewerSeat, room } : null;
}

/**
 * OLG-305: 招待観戦の基礎（招待URL導線のみ。projection配信はMatchDO側の別配線）。
 * hostだけが観戦用tokenを発行でき、そのtokenを知る人だけがread-onlyで参加できる。
 * 設計: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 4.6（MVPは1試合20人まで、登録済みアカウントのみ）。
 */
export const SPECTATOR_TOKEN_LENGTH = 16;
export const SPECTATOR_TOKEN_PATTERN = new RegExp(
  `^[${ROOM_CODE_ALPHABET}]{${SPECTATOR_TOKEN_LENGTH}}$`,
);
export const ROOM_MAX_SPECTATORS = 20;

export function parseSpectatorToken(value: unknown): string | null {
  return typeof value === 'string' && SPECTATOR_TOKEN_PATTERN.test(value) ? value : null;
}

export interface RoomSpectatorInviteResponse {
  type: 'roomSpectatorInvite';
  code: RoomCode;
  spectatorToken: string;
}

const ROOM_SPECTATOR_INVITE_KEYS = ['type', 'code', 'spectatorToken'] as const;

export function parseRoomSpectatorInviteResponse(
  value: unknown,
): RoomSpectatorInviteResponse | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, ROOM_SPECTATOR_INVITE_KEYS, ROOM_SPECTATOR_INVITE_KEYS) ||
    value.type !== 'roomSpectatorInvite'
  ) {
    return null;
  }
  const code = parseRoomCode(value.code);
  const spectatorToken = parseSpectatorToken(value.spectatorToken);
  return code && spectatorToken ? { type: 'roomSpectatorInvite', code, spectatorToken } : null;
}

/** hostReady/guestReadyはspectatorに渡さない（観戦者はstate/matchIdだけ知れればよい）。 */
export interface RoomSpectateDescriptor {
  code: RoomCode;
  state: RoomState;
  matchId: MatchId | null;
}

export interface RoomSpectateResponse {
  type: 'roomSpectate';
  spectatorCount: number;
  room: RoomSpectateDescriptor;
}

const ROOM_SPECTATE_DESCRIPTOR_KEYS = ['code', 'state', 'matchId'] as const;
const ROOM_SPECTATE_RESPONSE_KEYS = ['type', 'spectatorCount', 'room'] as const;

function parseRoomSpectateDescriptor(value: unknown): RoomSpectateDescriptor | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, ROOM_SPECTATE_DESCRIPTOR_KEYS, ROOM_SPECTATE_DESCRIPTOR_KEYS)
  ) {
    return null;
  }
  const code = parseRoomCode(value.code);
  if (
    !code ||
    typeof value.state !== 'string' ||
    !(ROOM_STATES as readonly string[]).includes(value.state)
  ) {
    return null;
  }
  const state = value.state as RoomState;
  if (state === 'starting') {
    const matchId = parseMatchId(value.matchId);
    return matchId ? { code, state, matchId } : null;
  }
  return value.matchId === null ? { code, state, matchId: null } : null;
}

export function parseRoomSpectateResponse(value: unknown): RoomSpectateResponse | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, ROOM_SPECTATE_RESPONSE_KEYS, ROOM_SPECTATE_RESPONSE_KEYS) ||
    value.type !== 'roomSpectate' ||
    !nonNegativeSafeInteger(value.spectatorCount) ||
    value.spectatorCount > ROOM_MAX_SPECTATORS
  ) {
    return null;
  }
  const room = parseRoomSpectateDescriptor(value.room);
  return room ? { type: 'roomSpectate', spectatorCount: value.spectatorCount, room } : null;
}

/**
 * OLG-305 残り: MatchDO側spectator配信。room段階の在籍確認(RoomSpectateResponse)とは別に、
 * 対戦が始まった後の盤面スナップショットをpollingで取得する。
 * projection: nullは対戦がまだ始まっていない(room.state !== 'starting'相当)ことを表す
 * — hostReady/guestReadyと同様、観戦者には「始まっていない」以上の room 内部状態は渡さない。
 */
export interface RoomSpectatorProjectionResponse {
  type: 'roomSpectatorProjection';
  projection: MatchSpectatorProjection | null;
}

const ROOM_SPECTATOR_PROJECTION_RESPONSE_KEYS = ['type', 'projection'] as const;

export function parseRoomSpectatorProjectionResponse(
  value: unknown,
): RoomSpectatorProjectionResponse | null {
  if (
    !plainObject(value) ||
    !exactKeys(
      value,
      ROOM_SPECTATOR_PROJECTION_RESPONSE_KEYS,
      ROOM_SPECTATOR_PROJECTION_RESPONSE_KEYS,
    ) ||
    value.type !== 'roomSpectatorProjection'
  ) {
    return null;
  }
  if (value.projection === null) {
    return { type: 'roomSpectatorProjection', projection: null };
  }
  const projection = parseMatchSpectatorProjection(value.projection);
  return projection ? { type: 'roomSpectatorProjection', projection } : null;
}

/**
 * OLG-400: デュエルスペース（G4）の共通actor一覧の土台。
 * 設計: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 3.3。NPCとPLAYERを同じ「店内にいる
 * デュエリスト」レイヤーへ、同じ大きさの名札として並べる。CHチャット・カウンター/常連席の
 * ような場所分けはG5以降のスコープで、ここでは持ち込まない。
 *
 * 初期版はロケール単位の単一スペースのみを扱う（`locale + duel_space_id + channel_number`の
 * うちchannel_numberはCHチャットが無いため未使用）。
 */
export const DUEL_SPACE_ACTOR_KINDS = ['npc', 'player'] as const;
export type DuelSpaceActorKind = (typeof DUEL_SPACE_ACTOR_KINDS)[number];

/** 対戦受付中 | 離席。「対戦中」は試合開始後にactor一覧から一旦退室させる運用のため今は持たない。 */
export const DUEL_SPACE_ACTOR_STATUSES = ['open', 'away'] as const;
export type DuelSpaceActorStatus = (typeof DUEL_SPACE_ACTOR_STATUSES)[number];

/**
 * 話す/観戦するはCHチャット・SpectatorProjection配線（G5、OLG-305）が前提のため未実装。
 * 今はNPCの「対戦する」（サーバー権威のNPC戦を開始する）だけが実際に機能する。
 * PLAYER actorは直接対戦申請（OLG-401）が無いため常に空配列になる。
 */
export const DUEL_SPACE_INTERACTIONS = ['battle'] as const;
export type DuelSpaceInteraction = (typeof DUEL_SPACE_INTERACTIONS)[number];

const DUEL_SPACE_ACTOR_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$/;

declare const duelSpaceActorIdBrand: unique symbol;
export type DuelSpaceActorId = string & { readonly [duelSpaceActorIdBrand]: true };

export function parseDuelSpaceActorId(value: unknown): DuelSpaceActorId | null {
  return typeof value === 'string' && DUEL_SPACE_ACTOR_ID_PATTERN.test(value)
    ? (value as DuelSpaceActorId)
    : null;
}

export interface DuelSpaceActor {
  actorId: DuelSpaceActorId;
  actorKind: DuelSpaceActorKind;
  displayName: string;
  /** 見た目はclient側の資産（カード絵等）から解決する。ここではopaqueなキーのみ運ぶ。 */
  portraitKey: string;
  status: DuelSpaceActorStatus;
  interactions: readonly DuelSpaceInteraction[];
}

export interface DuelSpaceResponse {
  type: 'duelSpace';
  updatedAtEpochMs: number;
  actors: readonly DuelSpaceActor[];
}

const DUEL_SPACE_ACTOR_KEYS = [
  'actorId',
  'actorKind',
  'displayName',
  'portraitKey',
  'status',
  'interactions',
] as const;

function boundedText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= maxLength;
}

function parseDuelSpaceActor(value: unknown): DuelSpaceActor | null {
  if (!plainObject(value) || !exactKeys(value, DUEL_SPACE_ACTOR_KEYS, DUEL_SPACE_ACTOR_KEYS)) {
    return null;
  }
  const actorId = parseDuelSpaceActorId(value.actorId);
  if (
    !actorId ||
    (value.actorKind !== 'npc' && value.actorKind !== 'player') ||
    !boundedText(value.displayName, 40) ||
    !boundedText(value.portraitKey, 40) ||
    !(DUEL_SPACE_ACTOR_STATUSES as readonly string[]).includes(value.status as string) ||
    !Array.isArray(value.interactions) ||
    value.interactions.length > DUEL_SPACE_INTERACTIONS.length ||
    new Set(value.interactions).size !== value.interactions.length ||
    !value.interactions.every((item) => (DUEL_SPACE_INTERACTIONS as readonly string[]).includes(item as string))
  ) {
    return null;
  }
  return {
    actorId,
    actorKind: value.actorKind,
    displayName: value.displayName,
    portraitKey: value.portraitKey,
    status: value.status as DuelSpaceActorStatus,
    interactions: value.interactions as DuelSpaceInteraction[],
  };
}

export function parseDuelSpaceResponse(value: unknown): DuelSpaceResponse | null {
  if (
    !plainObject(value) ||
    !exactKeys(
      value,
      ['type', 'updatedAtEpochMs', 'actors'],
      ['type', 'updatedAtEpochMs', 'actors'],
    ) ||
    value.type !== 'duelSpace' ||
    !nonNegativeSafeInteger(value.updatedAtEpochMs) ||
    !Array.isArray(value.actors) ||
    value.actors.length > 200
  ) {
    return null;
  }
  const actors: DuelSpaceActor[] = [];
  for (const raw of value.actors) {
    const actor = parseDuelSpaceActor(raw);
    if (!actor) return null;
    actors.push(actor);
  }
  return { type: 'duelSpace', updatedAtEpochMs: value.updatedAtEpochMs, actors };
}

/**
 * OLG-402: クイック対戦の待ち行列とサーバー自動マッチング。
 * 設計: docs/ONLINE_IMPLEMENTATION_BACKLOG.md 8章（P4: OLG-402）、
 * docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 2981行「待機者なし/相手が待機中」。
 *
 * OLG-300のroom（招待コード単位）と違い、queueは相手を選べない自動組み合わせのため
 * codeを持たない。`state:'matched'`になった時点でmatchId/seatを一度だけ確定し、
 * room同様に対戦本体（MatchDO.startPvpBattle）への実際の橋渡しは別増分の責務とする。
 */
export const QUEUE_STATES = ['waiting', 'matched'] as const;
export type QueueState = (typeof QUEUE_STATES)[number];

/** 待ち行列内でどちら側として組まれたか（room の host/guest に相当。先着/後着の別）。 */
export type QueueSeatId = 'first' | 'second';

export interface QueueResponse {
  type: 'queue';
  state: QueueState;
  /** state==='matched'の時だけ埋まる。MatchDOはこのIDでPvP対戦を開始する（OLG-301）。 */
  matchId: MatchId | null;
  seat: QueueSeatId | null;
}

const QUEUE_RESPONSE_KEYS = ['type', 'state', 'matchId', 'seat'] as const;

export function parseQueueResponse(value: unknown): QueueResponse | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, QUEUE_RESPONSE_KEYS, QUEUE_RESPONSE_KEYS) ||
    value.type !== 'queue' ||
    typeof value.state !== 'string' ||
    !(QUEUE_STATES as readonly string[]).includes(value.state)
  ) {
    return null;
  }
  const state = value.state as QueueState;
  if (state === 'matched') {
    const matchId = parseMatchId(value.matchId);
    if (!matchId || (value.seat !== 'first' && value.seat !== 'second')) return null;
    return { type: 'queue', state, matchId, seat: value.seat };
  }
  if (value.matchId !== null || value.seat !== null) return null;
  return { type: 'queue', state, matchId: null, seat: null };
}

/**
 * OLG-403: 参加前の「待機者なし/相手が待機中」表示（G4）。
 * 設計: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 375行「2段階表示」。
 *
 * 名前・レート・デッキ・所属CH・低人数時の正確な人数は出さない、という設計方針のため
 * 2値のみ返す。人数・待ち時間中央値の表示は将来のOLG-404以降で拡張する余地として残す。
 */
export const QUEUE_STATUS_PRESENCES = ['none', 'available'] as const;
export type QueueStatusPresence = (typeof QUEUE_STATUS_PRESENCES)[number];

export interface QueueStatusResponse {
  type: 'queueStatus';
  /** 'none': 待機者なし（今参加すると待つ可能性がある）。'available': 相手が待機中（すぐ始められそう）。 */
  presence: QueueStatusPresence;
}

const QUEUE_STATUS_RESPONSE_KEYS = ['type', 'presence'] as const;

export function parseQueueStatusResponse(value: unknown): QueueStatusResponse | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, QUEUE_STATUS_RESPONSE_KEYS, QUEUE_STATUS_RESPONSE_KEYS) ||
    value.type !== 'queueStatus' ||
    typeof value.presence !== 'string' ||
    !(QUEUE_STATUS_PRESENCES as readonly string[]).includes(value.presence)
  ) {
    return null;
  }
  return { type: 'queueStatus', presence: value.presence as QueueStatusPresence };
}

/**
 * OLG-407: 障害/混雑/メンテナンス/機能停止の状態表示（G4）。
 * 設計: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 2885行「障害/混雑/メンテナンス/feature停止の状態表示」。
 *
 * 運用者が手動で設定する現在のサービス状態。`level`は全体の深刻度（平常<混雑<障害<メンテナンス）、
 * `disabledFeatures`は`level`と独立に個別機能だけ止める場合の一覧（例: 対戦だけ止めて閲覧は続ける）。
 * queue滞留やエラー率からの自動検知はこの増分では持たず、値は常に運用者が明示的に設定したものだけを
 * 表示する（`ServiceStatusDO`参照）。
 */
export const SERVICE_STATUS_LEVELS = ['normal', 'congested', 'incident', 'maintenance'] as const;
export type ServiceStatusLevel = (typeof SERVICE_STATUS_LEVELS)[number];

/** オンライン機能のうち、個別に停止できる導線。CPU対戦はサーバーに依存しないため含まない。 */
export const SERVICE_STATUS_FEATURES = ['duelSpace', 'quickMatch', 'roomInvite'] as const;
export type ServiceStatusFeature = (typeof SERVICE_STATUS_FEATURES)[number];

export const MAX_SERVICE_STATUS_MESSAGE_LENGTH = 200;

export interface ServiceStatusResponse {
  type: 'serviceStatus';
  level: ServiceStatusLevel;
  /** 運用者が書く任意の告知文（例: 「19:00-19:30 メンテナンス予定」）。無ければnull。 */
  message: string | null;
  disabledFeatures: readonly ServiceStatusFeature[];
  updatedAtEpochMs: number;
}

const SERVICE_STATUS_RESPONSE_KEYS = ['type', 'level', 'message', 'disabledFeatures', 'updatedAtEpochMs'] as const;

function validServiceStatusMessage(value: unknown): value is string | null {
  if (value === null) return true;
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_SERVICE_STATUS_MESSAGE_LENGTH;
}

function validServiceStatusFeatures(value: unknown): value is ServiceStatusFeature[] {
  if (!Array.isArray(value)) return false;
  if (!value.every((feature) => (SERVICE_STATUS_FEATURES as readonly unknown[]).includes(feature))) {
    return false;
  }
  return new Set(value).size === value.length;
}

export function parseServiceStatusResponse(value: unknown): ServiceStatusResponse | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, SERVICE_STATUS_RESPONSE_KEYS, SERVICE_STATUS_RESPONSE_KEYS) ||
    value.type !== 'serviceStatus' ||
    typeof value.level !== 'string' ||
    !(SERVICE_STATUS_LEVELS as readonly string[]).includes(value.level) ||
    !validServiceStatusMessage(value.message) ||
    !validServiceStatusFeatures(value.disabledFeatures) ||
    !nonNegativeSafeInteger(value.updatedAtEpochMs)
  ) {
    return null;
  }
  return {
    type: 'serviceStatus',
    level: value.level as ServiceStatusLevel,
    message: value.message as string | null,
    disabledFeatures: value.disabledFeatures as ServiceStatusFeature[],
    updatedAtEpochMs: value.updatedAtEpochMs,
  };
}

/** 運用者が状態を書き換える時の入力（`ServiceStatusResponse`から`type`/`updatedAtEpochMs`を除いた形）。 */
export interface ServiceStatusUpdateInput {
  level: ServiceStatusLevel;
  message: string | null;
  disabledFeatures: readonly ServiceStatusFeature[];
}

const SERVICE_STATUS_UPDATE_INPUT_KEYS = ['level', 'message', 'disabledFeatures'] as const;

export function parseServiceStatusUpdateInput(value: unknown): ServiceStatusUpdateInput | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, SERVICE_STATUS_UPDATE_INPUT_KEYS, SERVICE_STATUS_UPDATE_INPUT_KEYS) ||
    typeof value.level !== 'string' ||
    !(SERVICE_STATUS_LEVELS as readonly string[]).includes(value.level) ||
    !validServiceStatusMessage(value.message) ||
    !validServiceStatusFeatures(value.disabledFeatures)
  ) {
    return null;
  }
  return {
    level: value.level as ServiceStatusLevel,
    message: value.message as string | null,
    disabledFeatures: value.disabledFeatures as ServiceStatusFeature[],
  };
}

/**
 * OLG-500: コミュニティガイドライン方針（通報分類・年齢帯・保存期間）。
 * `docs/ONLINE_SERVICE_DESIGN_2026-07-29.md` §3.4の数値をそのまま固定する（実装順はG5計画のStep A）。
 * CHチャット本体(OLG-501)より先に決めるべき方針のため、chat_message/chat_reportテーブルが無い今の時点でも
 * 値と判定ロジックだけを先に確定できる（OLG-406と同じ「DB配線より先に決定論ロジックを切り出す」パターン）。
 */

/** 通報時の分類。設計§3.4「通報」の分類とガイドライン本文の禁止項目を一致させる。 */
export const COMMUNITY_REPORT_CATEGORIES = [
  'abusiveLanguage',
  'discriminationOrSexual',
  'personalInformation',
  'threatOrSelfHarm',
  'rmtOrFraud',
  'spam',
  'other',
] as const;
export type CommunityReportCategory = (typeof COMMUNITY_REPORT_CATEGORIES)[number];

export function parseCommunityReportCategory(value: unknown): CommunityReportCategory | null {
  return typeof value === 'string' &&
    (COMMUNITY_REPORT_CATEGORIES as readonly string[]).includes(value)
    ? (value as CommunityReportCategory)
    : null;
}

/**
 * OLG-502: 通報の受付番号。設計§3.4「通報」+ 3002行「report受付番号...を本人が確認できる」。
 * OLG-406(問い合わせ・意見)の`SUP-YYYYMMDD-######`と同じ形にし、対応する人が電話・チャットで
 * 読み上げやすくする。プレフィックスだけ`RPT-`にして問い合わせの受付番号と混同しないようにする
 * （設計3.5「プレイヤー通報とは別キューにし」の通り、両者は別物として扱う）。
 * ここは見た目の検査だけ（存在確認・一意性はDB/呼び出し側の責務、`generateReportReceiptId`参照）。
 */
const REPORT_RECEIPT_ID_PATTERN = /^RPT-\d{8}-\d{6}$/;

/** 通報の受付番号の見た目が正しいか(存在確認はしない) */
export function isValidReportReceiptIdFormat(receiptId: unknown): receiptId is string {
  return typeof receiptId === 'string' && REPORT_RECEIPT_ID_PATTERN.test(receiptId);
}

/**
 * OLG-502: 通報の送信リクエスト。設計§3.4「メッセージ長押し/メニューから1操作で通報」
 * 「対象メッセージ、前後の文脈、CH、時刻、送信者、通報者を証跡として固定」のうち、
 * client側が送信時点で持てる分（対象メッセージ・前後の文脈・CH・分類）をここで定義する。
 * 時刻・送信者・通報者はDB/認証側が確定するため request側には含めない
 * （`server/src/moderation/reportEvidenceSnapshot.ts`の`BuildReportEvidenceSnapshotInput`参照。
 * targetMessage/contextBefore/contextAfter/channel/categoryはそちらと同じ意味・同じ値を指すが、
 * そちらは証跡を固定した後の形、こちらは送信前の生の入力）。
 * `parseServiceStatusUpdateInput`と同じく、requestは`type`を持たない入力形にする
 * （responseと違い複数種別を1つの受信口で捌く必要が無いため）。
 */
export interface ReportSubmissionTargetMessage {
  readonly messageId: string;
  readonly body: string;
}

const REPORT_SUBMISSION_TARGET_MESSAGE_KEYS = ['messageId', 'body'] as const;

function validReportSubmissionTargetMessage(value: unknown): value is ReportSubmissionTargetMessage {
  return (
    plainObject(value) &&
    exactKeys(value, REPORT_SUBMISSION_TARGET_MESSAGE_KEYS, REPORT_SUBMISSION_TARGET_MESSAGE_KEYS) &&
    typeof value.messageId === 'string' &&
    value.messageId.length > 0 &&
    typeof value.body === 'string'
  );
}

/**
 * OLG-502: 通報証跡の前後文脈に使う上限。片側の件数と本文の文字数。
 * client送信時のリクエスト検査(このファイルの`validReportSubmissionContextMessages`)と
 * server側の証跡固定(`server/src/moderation/reportEvidenceSnapshot.ts`)の両方で同じ値を
 * 使う必要があるため、両者から参照できる共有パッケージのprotocolに定義を置く
 * （値がずれるとclient/serverのどちらか一方だけ緩い検査になってしまう）。
 * 本文の上限はdesign 3.4のCH投稿自体の上限（「1投稿120文字まで」）と同じにしてある。
 */
export const MAX_REPORT_EVIDENCE_CONTEXT_MESSAGES = 10;
export const MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH = 120;

/** 前後文脈1件ずつが正しい形で、片側の件数・本文の文字数が上限を超えていないか判定する。 */
function validReportSubmissionContextMessages(
  value: unknown,
): value is readonly ReportSubmissionTargetMessage[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_REPORT_EVIDENCE_CONTEXT_MESSAGES &&
    value.every(
      (message) =>
        validReportSubmissionTargetMessage(message) &&
        message.body.length <= MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH,
    )
  );
}

/**
 * OLG-502: 通報リクエストの再送用の一意キー(idempotencyKey)。
 * `server/src/moderation/reportSubmissionLogic.ts`の`submitReportWithReceiptRetry`が
 * 「同一キー・同一証跡の再送は証跡を増やさず既存の受付番号を返す」判定に使う値と同じもので、
 * clientは通報操作(ボタン押下)ごとに1つ払い出し、通信失敗時の再送でも同じ値を使い回す想定
 * （`web/src/online/shopOrderStorage.ts`のIdempotency-Keyと同じ考え方）。
 * 形式は`server/src/ledger/ownershipBpLedgerStore.ts`のIDEMPOTENCY_KEY_PATTERNと揃えてある。
 */
export const REPORT_SUBMISSION_IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function isValidReportSubmissionIdempotencyKey(value: unknown): value is string {
  return typeof value === 'string' && REPORT_SUBMISSION_IDEMPOTENCY_KEY_PATTERN.test(value);
}

export interface ReportSubmissionInput {
  readonly channel: string;
  readonly category: CommunityReportCategory;
  readonly targetMessage: ReportSubmissionTargetMessage;
  /** 対象メッセージより前の文脈。古い→新しい順（対象の直前で終わる）を想定。 */
  readonly contextBefore: readonly ReportSubmissionTargetMessage[];
  /** 対象メッセージより後の文脈。対象の直後から始まる順を想定。 */
  readonly contextAfter: readonly ReportSubmissionTargetMessage[];
  /** 再送用の一意キー。同一キーの再送は同じ通報とみなす(`isValidReportSubmissionIdempotencyKey`)。 */
  readonly idempotencyKey: string;
}

const REPORT_SUBMISSION_INPUT_KEYS = [
  'channel',
  'category',
  'targetMessage',
  'contextBefore',
  'contextAfter',
  'idempotencyKey',
] as const;

/** 通報リクエストの見た目が正しいか判定する(業務検査は`validateReportSubmission`側の責務)。 */
export function parseReportSubmissionInput(value: unknown): ReportSubmissionInput | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, REPORT_SUBMISSION_INPUT_KEYS, REPORT_SUBMISSION_INPUT_KEYS) ||
    typeof value.channel !== 'string' ||
    value.channel.length === 0 ||
    parseCommunityReportCategory(value.category) === null ||
    !validReportSubmissionTargetMessage(value.targetMessage) ||
    !validReportSubmissionContextMessages(value.contextBefore) ||
    !validReportSubmissionContextMessages(value.contextAfter) ||
    !isValidReportSubmissionIdempotencyKey(value.idempotencyKey)
  ) {
    return null;
  }
  return {
    channel: value.channel,
    category: value.category as CommunityReportCategory,
    targetMessage: { messageId: value.targetMessage.messageId, body: value.targetMessage.body },
    contextBefore: value.contextBefore.map((message) => ({
      messageId: message.messageId,
      body: message.body,
    })),
    contextAfter: value.contextAfter.map((message) => ({
      messageId: message.messageId,
      body: message.body,
    })),
    idempotencyKey: value.idempotencyKey,
  };
}

/**
 * 対象メッセージ本文に固定できる最大文字数。design 3.4のCH投稿上限（「1投稿120文字まで」）と
 * 揃えてある。`server/src/moderation/reportEvidenceSnapshot.ts`の
 * `MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH`（同じ値）は「投稿側の検査をすり抜けた異常系」への
 * 二重ガード（超過分を切り詰める）であるのに対し、こちらは送信時点で弾く一次ゲートにあたる。
 */
export const REPORT_SUBMISSION_TARGET_MESSAGE_BODY_MAX_LENGTH = 120;

export const REPORT_SUBMISSION_VALIDATION_REJECTION_REASONS = [
  'TARGET_MESSAGE_BODY_EMPTY',
  'TARGET_MESSAGE_BODY_TOO_LONG',
] as const;
export type ReportSubmissionValidationRejectionReason =
  (typeof REPORT_SUBMISSION_VALIDATION_REJECTION_REASONS)[number];

export type ReportSubmissionValidation =
  | { ok: true }
  | { ok: false; reason: ReportSubmissionValidationRejectionReason };

/**
 * 通報の送信内容が受理できる形か判定する（存在確認・永続化はしない）。
 * `parseReportSubmissionInput`が型/構造（キーの過不足・各値の型）だけを見るのに対し、
 * こちらは既に構造検査を通った値の意味を検査する: 対象メッセージ本文が空でないか、
 * design 3.4のCH投稿上限を超えていないか。
 * `validateSupportTicketSubmission`と違い本文をtrimしない
 * （対象メッセージ本文は証跡としてそのまま固定する値のため、元の見た目を変えない）。
 */
export function validateReportSubmission(input: ReportSubmissionInput): ReportSubmissionValidation {
  if (input.targetMessage.body.trim().length === 0) {
    return { ok: false, reason: 'TARGET_MESSAGE_BODY_EMPTY' };
  }
  if (input.targetMessage.body.length > REPORT_SUBMISSION_TARGET_MESSAGE_BODY_MAX_LENGTH) {
    return { ok: false, reason: 'TARGET_MESSAGE_BODY_TOO_LONG' };
  }
  return { ok: true };
}

/**
 * OLG-502: 通報の送信レスポンス。設計3.4「report受付番号...を本人が確認できる」
 * (2908行、block節にある記述だが通報自体にも同じく適用する)。
 * `SupportTicketResponse`/`parseSupportTicketResponse`(OLG-406)と同じ形にする
 * (`type`で複数レスポンス種別を1つの受信口で見分けられるようにし、`receiptId`は
 * `isValidReportReceiptIdFormat`で見た目を検査する)。`category`は送信したリクエストの
 * 分類をそのまま返し、client側が「何を通報したか」を確認画面へ出せるようにする
 * (`SupportTicketResponse.kind`と同じ役割)。
 */
export interface ReportSubmissionResponse {
  type: 'reportSubmission';
  receiptId: string;
  category: CommunityReportCategory;
}

const REPORT_SUBMISSION_RESPONSE_KEYS = ['type', 'receiptId', 'category'] as const;

/** 通報レスポンスの見た目が正しいか判定し、正しければそのまま返す。 */
export function parseReportSubmissionResponse(value: unknown): ReportSubmissionResponse | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, REPORT_SUBMISSION_RESPONSE_KEYS, REPORT_SUBMISSION_RESPONSE_KEYS) ||
    value.type !== 'reportSubmission' ||
    !isValidReportReceiptIdFormat(value.receiptId) ||
    parseCommunityReportCategory(value.category) === null
  ) {
    return null;
  }
  return {
    type: 'reportSubmission',
    receiptId: value.receiptId,
    category: value.category as CommunityReportCategory,
  };
}

/**
 * CH投稿可能年齢の年齢帯。設計§3.4「年齢不明または低年齢プレイヤーを自由入力可能にする条件は、
 * 公開前に別途決定する」に対し、決まるまでの安全側初期値を`unconfirmed`/`underAgeRestricted`として
 * hard-codeする（G5_IMPLEMENTATION_PLAN §1論点1）。confirmedAdultOrTeen側の確認手段自体は未決定。
 */
export const CHAT_AGE_BANDS = ['unconfirmed', 'underAgeRestricted', 'confirmedAdultOrTeen'] as const;
export type ChatAgeBand = (typeof CHAT_AGE_BANDS)[number];

/** CHでの投稿種別。設計§3.4「許可」に一致させる。 */
export const CHAT_POST_KINDS = ['freeformText', 'officialTemplate', 'sticker'] as const;
export type ChatPostKind = (typeof CHAT_POST_KINDS)[number];

/**
 * 年齢帯ごとに許可される投稿種別。安全側初期値は「年齢帯を確認できない間は閲覧と定型スタンプのみ」
 * （設計§3.4）。confirmedAdultOrTeenだけ自由記述を許可する。
 */
export function resolveAllowedChatPostKinds(ageBand: ChatAgeBand): readonly ChatPostKind[] {
  if (ageBand === 'confirmedAdultOrTeen') {
    return CHAT_POST_KINDS;
  }
  return ['officialTemplate', 'sticker'];
}

/** 通常チャット原文の保存日数。設計§3.4初期案。 */
export const CHAT_MESSAGE_RETENTION_DAYS = 90;
/** 通報証跡・制裁監査の保存日数（対応終了後起算）。設計§3.4初期案。 */
export const MODERATION_RECORD_RETENTION_DAYS = 365;

const MS_PER_RETENTION_DAY = 24 * 60 * 60 * 1_000;

/** 通常チャット原文が保存期限を過ぎたか。createdAtEpochMsからCHAT_MESSAGE_RETENTION_DAYS日で判定する。 */
export function isChatMessagePastRetention(createdAtEpochMs: number, nowEpochMs: number): boolean {
  if (!nonNegativeSafeInteger(createdAtEpochMs) || !nonNegativeSafeInteger(nowEpochMs)) return false;
  return nowEpochMs - createdAtEpochMs >= CHAT_MESSAGE_RETENTION_DAYS * MS_PER_RETENTION_DAY;
}

/**
 * 通報証跡・制裁監査が保存期限を過ぎたか。対応終了時刻(resolvedAtEpochMs)起算で
 * MODERATION_RECORD_RETENTION_DAYS日。未解決(null)は削除対象にしない。
 */
export function isModerationRecordPastRetention(
  resolvedAtEpochMs: number | null,
  nowEpochMs: number,
): boolean {
  if (resolvedAtEpochMs === null) return false;
  if (!nonNegativeSafeInteger(resolvedAtEpochMs) || !nonNegativeSafeInteger(nowEpochMs)) return false;
  return nowEpochMs - resolvedAtEpochMs >= MODERATION_RECORD_RETENTION_DAYS * MS_PER_RETENTION_DAY;
}

/**
 * OLG-406: 問い合わせ・意見（G4）。
 * 設計: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 249行 3.5「問い合わせ・意見」。
 *
 * 種別/kind判定・診断情報の同意ゲートはclient（送信前プレビュー）とserver（authoritative
 * 検証）の両方が同じ判定をする必要があるため、他の型/parseと同じくprotocolへ置く。
 * DB書き込み・受付番号生成（乱数を要る）はserver専用のため`server/src/support/`に残す
 * （`server/src/support/supportTicketLogic.ts`）。元はOLG-115（招待コード）と同じ先行順序で
 * DB/認証配線を持たない決定論的ロジックだけを先に置いたものを、実配線時にここへ移した。
 */
export const SUPPORT_TICKET_CATEGORIES = [
  'bug',
  'rule',
  'balance',
  'ui',
  'account',
  'match_trade',
  'request',
  'other',
] as const;
export type SupportTicketCategory = (typeof SUPPORT_TICKET_CATEGORIES)[number];

/** 返信が必要な問い合わせと、返信不要の意見を分ける */
export const SUPPORT_TICKET_KINDS = ['response_required', 'feedback_only'] as const;
export type SupportTicketKind = (typeof SUPPORT_TICKET_KINDS)[number];

export const SUPPORT_TICKET_BODY_MIN_LENGTH = 1;
export const SUPPORT_TICKET_BODY_MAX_LENGTH = 4000;

export const SUPPORT_TICKET_SUBMISSION_REJECTION_REASONS = [
  'CATEGORY_INVALID',
  'KIND_INVALID',
  'BODY_EMPTY',
  'BODY_TOO_LONG',
] as const;
export type SupportTicketSubmissionRejectionReason =
  (typeof SUPPORT_TICKET_SUBMISSION_REJECTION_REASONS)[number];

export type SupportTicketSubmissionValidation =
  | { ok: true; body: string }
  | { ok: false; reason: SupportTicketSubmissionRejectionReason };

/**
 * 送信内容が受理できる形か判定する(存在確認・永続化はしない)。
 * `input.body`は前後空白を除いた長さで判定するが、返す`body`はtrim後の値
 * (保存・表示はtrim後の値を正本にする)。
 */
export function validateSupportTicketSubmission(input: {
  category?: unknown;
  kind?: unknown;
  body?: unknown;
}): SupportTicketSubmissionValidation {
  if (!(SUPPORT_TICKET_CATEGORIES as readonly unknown[]).includes(input?.category)) {
    return { ok: false, reason: 'CATEGORY_INVALID' };
  }
  if (!(SUPPORT_TICKET_KINDS as readonly unknown[]).includes(input?.kind)) {
    return { ok: false, reason: 'KIND_INVALID' };
  }
  const body = typeof input?.body === 'string' ? input.body.trim() : '';
  if (body.length < SUPPORT_TICKET_BODY_MIN_LENGTH) {
    return { ok: false, reason: 'BODY_EMPTY' };
  }
  if (body.length > SUPPORT_TICKET_BODY_MAX_LENGTH) {
    return { ok: false, reason: 'BODY_TOO_LONG' };
  }
  return { ok: true, body };
}

/** 設計3.5「同意を得てbuild ID、OS、ブラウザ、画面サイズ、locale、通信状態を添付」の対象項目 */
export const SUPPORT_TICKET_OPTIONAL_DIAGNOSTIC_FIELDS = [
  'buildId',
  'os',
  'browser',
  'screenSize',
  'locale',
  'networkStatus',
] as const;
export type SupportTicketOptionalDiagnosticField =
  (typeof SUPPORT_TICKET_OPTIONAL_DIAGNOSTIC_FIELDS)[number];

export interface SupportTicketDiagnosticContext {
  matchId?: string | null;
  eventSequence?: number | null;
  buildId?: string | null;
  os?: string | null;
  browser?: string | null;
  screenSize?: string | null;
  locale?: string | null;
  networkStatus?: string | null;
}

/**
 * 送信前に確認できる診断情報のプレビューを作る
 * (設計3.5「自由記述を送る前に、含まれる診断情報を確認できる」)。
 *
 * `context.matchId`/`context.eventSequence`(対戦中の自動添付情報)は同意の対象外で、
 * 値があれば常に含める。`SUPPORT_TICKET_OPTIONAL_DIAGNOSTIC_FIELDS`は`consent`が真の時だけ
 * 含める。clientは送信前にこの戻り値をそのままユーザーへ見せ、送信bodyにもそのまま使う。
 */
export function buildSupportTicketDiagnosticSnapshot(
  context: SupportTicketDiagnosticContext | null | undefined,
  consent: boolean,
): Record<string, string | number> {
  const snapshot: Record<string, string | number> = {};
  const ctx = context ?? {};
  if (ctx.matchId != null && ctx.eventSequence != null) {
    snapshot.matchId = ctx.matchId;
    snapshot.eventSequence = ctx.eventSequence;
  }
  if (consent) {
    for (const field of SUPPORT_TICKET_OPTIONAL_DIAGNOSTIC_FIELDS) {
      const value = ctx[field];
      if (value != null) snapshot[field] = value;
    }
  }
  return snapshot;
}

const SUPPORT_RECEIPT_ID_PATTERN = /^SUP-\d{8}-\d{6}$/;

/** 受付番号の見た目が正しいか(存在確認はしない) */
export function isValidSupportReceiptIdFormat(receiptId: unknown): receiptId is string {
  return typeof receiptId === 'string' && SUPPORT_RECEIPT_ID_PATTERN.test(receiptId);
}

/** 送信後に受付番号を表示する(設計3.5)。 */
export interface SupportTicketResponse {
  type: 'supportTicket';
  receiptId: string;
  kind: SupportTicketKind;
}

const SUPPORT_TICKET_RESPONSE_KEYS = ['type', 'receiptId', 'kind'] as const;

export function parseSupportTicketResponse(value: unknown): SupportTicketResponse | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, SUPPORT_TICKET_RESPONSE_KEYS, SUPPORT_TICKET_RESPONSE_KEYS) ||
    value.type !== 'supportTicket' ||
    !isValidSupportReceiptIdFormat(value.receiptId) ||
    typeof value.kind !== 'string' ||
    !(SUPPORT_TICKET_KINDS as readonly string[]).includes(value.kind)
  ) {
    return null;
  }
  return { type: 'supportTicket', receiptId: value.receiptId, kind: value.kind as SupportTicketKind };
}

/**
 * OLG-406 残り: 管理画面キュー分離（設計3.5「プレイヤー通報とは別キューにし、管理画面で状態と
 * 対応履歴を管理する」）。一覧・状態遷移の入出力DTOをここに置き、DB問い合わせ自体は
 * `server/src/support/supportTicketStore.ts`に残す(送信側と同じ役割分担)。認証は
 * `serviceStatusAccessController.ts`と同じ固定bearer token方式(`SUPPORT_TICKET_ADMIN_TOKEN`)。
 */
export const SUPPORT_TICKET_STATUSES = ['open', 'in_progress', 'resolved', 'closed'] as const;
export type SupportTicketStatus = (typeof SUPPORT_TICKET_STATUSES)[number];

export const SUPPORT_TICKET_ADMIN_LIST_LIMIT_DEFAULT = 50;
export const SUPPORT_TICKET_ADMIN_LIST_LIMIT_MAX = 100;

export interface SupportTicketAdminSummary {
  ticketId: string;
  receiptId: string;
  category: SupportTicketCategory;
  kind: SupportTicketKind;
  status: SupportTicketStatus;
  body: string;
  submittedAtEpochMs: number;
}

export interface SupportTicketAdminListResponse {
  type: 'supportTicketAdminList';
  tickets: readonly SupportTicketAdminSummary[];
}

const SUPPORT_TICKET_ADMIN_SUMMARY_KEYS = [
  'ticketId',
  'receiptId',
  'category',
  'kind',
  'status',
  'body',
  'submittedAtEpochMs',
] as const;

function parseSupportTicketAdminSummary(value: unknown): SupportTicketAdminSummary | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, SUPPORT_TICKET_ADMIN_SUMMARY_KEYS, SUPPORT_TICKET_ADMIN_SUMMARY_KEYS) ||
    typeof value.ticketId !== 'string' ||
    value.ticketId.length < 1 ||
    !isValidSupportReceiptIdFormat(value.receiptId) ||
    typeof value.category !== 'string' ||
    !(SUPPORT_TICKET_CATEGORIES as readonly string[]).includes(value.category) ||
    typeof value.kind !== 'string' ||
    !(SUPPORT_TICKET_KINDS as readonly string[]).includes(value.kind) ||
    typeof value.status !== 'string' ||
    !(SUPPORT_TICKET_STATUSES as readonly string[]).includes(value.status) ||
    typeof value.body !== 'string' ||
    value.body.length < SUPPORT_TICKET_BODY_MIN_LENGTH ||
    value.body.length > SUPPORT_TICKET_BODY_MAX_LENGTH ||
    !nonNegativeSafeInteger(value.submittedAtEpochMs)
  ) {
    return null;
  }
  return {
    ticketId: value.ticketId,
    receiptId: value.receiptId,
    category: value.category as SupportTicketCategory,
    kind: value.kind as SupportTicketKind,
    status: value.status as SupportTicketStatus,
    body: value.body,
    submittedAtEpochMs: value.submittedAtEpochMs,
  };
}

const SUPPORT_TICKET_ADMIN_LIST_RESPONSE_KEYS = ['type', 'tickets'] as const;

export function parseSupportTicketAdminListResponse(
  value: unknown,
): SupportTicketAdminListResponse | null {
  if (
    !plainObject(value) ||
    !exactKeys(
      value,
      SUPPORT_TICKET_ADMIN_LIST_RESPONSE_KEYS,
      SUPPORT_TICKET_ADMIN_LIST_RESPONSE_KEYS,
    ) ||
    value.type !== 'supportTicketAdminList' ||
    !Array.isArray(value.tickets)
  ) {
    return null;
  }
  const tickets: SupportTicketAdminSummary[] = [];
  for (const raw of value.tickets) {
    const parsed = parseSupportTicketAdminSummary(raw);
    if (!parsed) return null;
    tickets.push(parsed);
  }
  return { type: 'supportTicketAdminList', tickets };
}

/**
 * 一覧のfilter/pagination入力（POST本文で受け取る）。
 * `authRequest.ts`の`requestTarget`はsame-origin fetch metadata検査の一部としてquery string自体を
 * 拒否する（同一originでも`?`が付いたURLは弾く）ため、一覧もGET+query paramsではなく他の書き込み系
 * と同じPOST JSON bodyに揃える。
 */
export interface SupportTicketAdminListInput {
  status: SupportTicketStatus | null;
  before: string | null;
  limit: number | null;
}

const SUPPORT_TICKET_ADMIN_LIST_INPUT_KEYS = ['status', 'before', 'limit'] as const;

export interface SupportTicketAdminListQuery {
  status: SupportTicketStatus | null;
  beforeEpochMs: number | null;
  limit: number;
}

export function parseSupportTicketAdminListInput(value: unknown): SupportTicketAdminListQuery | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, SUPPORT_TICKET_ADMIN_LIST_INPUT_KEYS, SUPPORT_TICKET_ADMIN_LIST_INPUT_KEYS)
  ) {
    return null;
  }
  let status: SupportTicketStatus | null = null;
  if (value.status !== null) {
    if (
      typeof value.status !== 'string' ||
      !(SUPPORT_TICKET_STATUSES as readonly string[]).includes(value.status)
    ) {
      return null;
    }
    status = value.status as SupportTicketStatus;
  }
  let beforeEpochMs: number | null = null;
  if (value.before !== null) {
    if (typeof value.before !== 'string') return null;
    const parsed = Date.parse(value.before);
    if (!Number.isFinite(parsed)) return null;
    beforeEpochMs = parsed;
  }
  let limit = SUPPORT_TICKET_ADMIN_LIST_LIMIT_DEFAULT;
  if (value.limit !== null) {
    if (!Number.isSafeInteger(value.limit) || (value.limit as number) < 1) return null;
    limit = value.limit as number;
  }
  return { status, beforeEpochMs, limit: Math.min(limit, SUPPORT_TICKET_ADMIN_LIST_LIMIT_MAX) };
}

const TICKET_ID_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_SUPPORT_TICKET_ADMIN_NOTE_LENGTH = 500;

/** 状態遷移の入力（POST本文）。open/in_progress/resolved/closedの間は自由に遷移できる。
 * `note`は対応履歴(support_audit)へ残す任意メモ。 */
export interface SupportTicketAdminStatusUpdateInput {
  ticketId: string;
  status: SupportTicketStatus;
  note: string | null;
}

const SUPPORT_TICKET_ADMIN_STATUS_UPDATE_KEYS = ['ticketId', 'status', 'note'] as const;

export function parseSupportTicketAdminStatusUpdateInput(
  value: unknown,
): SupportTicketAdminStatusUpdateInput | null {
  if (
    !plainObject(value) ||
    !exactKeys(
      value,
      SUPPORT_TICKET_ADMIN_STATUS_UPDATE_KEYS,
      SUPPORT_TICKET_ADMIN_STATUS_UPDATE_KEYS,
    ) ||
    typeof value.ticketId !== 'string' ||
    !TICKET_ID_UUID_PATTERN.test(value.ticketId) ||
    typeof value.status !== 'string' ||
    !(SUPPORT_TICKET_STATUSES as readonly string[]).includes(value.status) ||
    (value.note !== null &&
      (typeof value.note !== 'string' || value.note.length > MAX_SUPPORT_TICKET_ADMIN_NOTE_LENGTH))
  ) {
    return null;
  }
  return {
    ticketId: value.ticketId,
    status: value.status as SupportTicketStatus,
    note: value.note as string | null,
  };
}

/**
 * OLG-406 残り: 返信スレッド(support_message)。この増分は運用者側(管理画面キュー)の
 * 一覧・返信だけを配線する(player側の閲覧/追記導線は別増分、
 * `server/migrations/20260812140000_support_ticket_messages.sql`のコメント参照)。
 * senderは将来player側を足すことを見込んでunion型のまま持つが、この増分でclientから
 * 選べるのは管理画面が固定で送る'admin'だけ。
 */
export const SUPPORT_MESSAGE_SENDERS = ['admin', 'player'] as const;
export type SupportMessageSender = (typeof SUPPORT_MESSAGE_SENDERS)[number];

export const SUPPORT_MESSAGE_BODY_MIN_LENGTH = 1;
export const SUPPORT_MESSAGE_BODY_MAX_LENGTH = 2000;

export interface SupportMessage {
  messageId: string;
  sender: SupportMessageSender;
  body: string;
  createdAtEpochMs: number;
}

export interface SupportMessageListResponse {
  type: 'supportMessageList';
  messages: readonly SupportMessage[];
}

const SUPPORT_MESSAGE_KEYS = ['messageId', 'sender', 'body', 'createdAtEpochMs'] as const;

function parseSupportMessage(value: unknown): SupportMessage | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, SUPPORT_MESSAGE_KEYS, SUPPORT_MESSAGE_KEYS) ||
    typeof value.messageId !== 'string' ||
    value.messageId.length < 1 ||
    typeof value.sender !== 'string' ||
    !(SUPPORT_MESSAGE_SENDERS as readonly string[]).includes(value.sender) ||
    typeof value.body !== 'string' ||
    value.body.length < SUPPORT_MESSAGE_BODY_MIN_LENGTH ||
    value.body.length > SUPPORT_MESSAGE_BODY_MAX_LENGTH ||
    !nonNegativeSafeInteger(value.createdAtEpochMs)
  ) {
    return null;
  }
  return {
    messageId: value.messageId,
    sender: value.sender as SupportMessageSender,
    body: value.body,
    createdAtEpochMs: value.createdAtEpochMs,
  };
}

const SUPPORT_MESSAGE_LIST_RESPONSE_KEYS = ['type', 'messages'] as const;

export function parseSupportMessageListResponse(value: unknown): SupportMessageListResponse | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, SUPPORT_MESSAGE_LIST_RESPONSE_KEYS, SUPPORT_MESSAGE_LIST_RESPONSE_KEYS) ||
    value.type !== 'supportMessageList' ||
    !Array.isArray(value.messages)
  ) {
    return null;
  }
  const messages: SupportMessage[] = [];
  for (const raw of value.messages) {
    const parsed = parseSupportMessage(raw);
    if (!parsed) return null;
    messages.push(parsed);
  }
  return { type: 'supportMessageList', messages };
}

/** 一覧・返信どちらもticketIdだけを鍵にする(管理画面はticket一覧から辿るためreceiptIdは持たない)。 */
export interface SupportMessageListInput {
  ticketId: string;
}

const SUPPORT_MESSAGE_LIST_INPUT_KEYS = ['ticketId'] as const;

export function parseSupportMessageListInput(value: unknown): SupportMessageListInput | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, SUPPORT_MESSAGE_LIST_INPUT_KEYS, SUPPORT_MESSAGE_LIST_INPUT_KEYS) ||
    typeof value.ticketId !== 'string' ||
    !TICKET_ID_UUID_PATTERN.test(value.ticketId)
  ) {
    return null;
  }
  return { ticketId: value.ticketId };
}

export interface SupportMessageReplyInput {
  ticketId: string;
  body: string;
}

const SUPPORT_MESSAGE_REPLY_INPUT_KEYS = ['ticketId', 'body'] as const;

export function parseSupportMessageReplyInput(value: unknown): SupportMessageReplyInput | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, SUPPORT_MESSAGE_REPLY_INPUT_KEYS, SUPPORT_MESSAGE_REPLY_INPUT_KEYS) ||
    typeof value.ticketId !== 'string' ||
    !TICKET_ID_UUID_PATTERN.test(value.ticketId) ||
    typeof value.body !== 'string' ||
    value.body.length < SUPPORT_MESSAGE_BODY_MIN_LENGTH ||
    value.body.length > SUPPORT_MESSAGE_BODY_MAX_LENGTH
  ) {
    return null;
  }
  return { ticketId: value.ticketId, body: value.body };
}

/**
 * OLG-406 残り: player側の返信スレッド閲覧・追記(`server/src/http/supportAccessController.ts`)。
 * 管理画面(`SupportMessageListInput`/`SupportMessageReplyInput`)はticketIdで辿るが、
 * playerは受付番号(receiptId、送信後の画面にしか表示されない設計)しか持たないため
 * receiptIdを鍵にする。receiptIdが呼び出し元accountの所有物かどうかの確認はserver側
 * (`supportTicketStore`)の責務で、ここでは形式だけを検査する。
 */
export interface SupportTicketThreadRequest {
  receiptId: string;
}

const SUPPORT_TICKET_THREAD_REQUEST_KEYS = ['receiptId'] as const;

export function parseSupportTicketThreadRequest(value: unknown): SupportTicketThreadRequest | null {
  if (
    !plainObject(value) ||
    !exactKeys(value, SUPPORT_TICKET_THREAD_REQUEST_KEYS, SUPPORT_TICKET_THREAD_REQUEST_KEYS) ||
    !isValidSupportReceiptIdFormat(value.receiptId)
  ) {
    return null;
  }
  return { receiptId: value.receiptId };
}

export interface SupportTicketPlayerReplyInput {
  receiptId: string;
  body: string;
}

const SUPPORT_TICKET_PLAYER_REPLY_INPUT_KEYS = ['receiptId', 'body'] as const;

export function parseSupportTicketPlayerReplyInput(
  value: unknown,
): SupportTicketPlayerReplyInput | null {
  if (
    !plainObject(value) ||
    !exactKeys(
      value,
      SUPPORT_TICKET_PLAYER_REPLY_INPUT_KEYS,
      SUPPORT_TICKET_PLAYER_REPLY_INPUT_KEYS,
    ) ||
    !isValidSupportReceiptIdFormat(value.receiptId) ||
    typeof value.body !== 'string' ||
    value.body.length < SUPPORT_MESSAGE_BODY_MIN_LENGTH ||
    value.body.length > SUPPORT_MESSAGE_BODY_MAX_LENGTH
  ) {
    return null;
  }
  return { receiptId: value.receiptId, body: value.body };
}
