import {
  CONTENT_VERSION,
  DEFAULT_FORMAT,
  ENGINE_VERSION,
  actingPlayer,
  applyActionWithCardTrace,
  checkDeckForMatchStart,
  checkDeckForSave,
  createBattle,
  describeDeckViolations,
  fingerprintOf,
  formatByVersionId,
  formatVersionId,
  legalActions,
  sampleArchetypeDecks,
  searchAi,
  stableStringify,
  stateHash,
  type BattleAction,
  type BattleCardLocation,
  type BattleCardMutation,
  type BattleEvent,
  type BattleState,
  type DeckLegality,
  type DeckList,
  type EndReason,
  type PlayerIndex,
} from '@bravers/engine';

// OLG-207: デッキ保存時の合法性判定はengineのcheckDeckForSave/DEFAULT_FORMATをそのまま使う。
// server側にルールを複製しない(3か所の入口が同じ判定へ委譲するというdeckLegality.tsの設計を守る)。
export { DEFAULT_FORMAT, checkDeckForSave, describeDeckViolations };
export type { DeckLegality, DeckList };

// OLG-202: starterの中身はengineのstarterContents()から取る。@bravers/engineの直接importは
// このadapterからしか許されない(scripts/check-server-engine-boundary.mjs)ため、ここで中継する。
// バトル実行そのものとは無関係だが、engineパッケージ境界の唯一のゲートという役割に相乗りする。
export {
  releasedStarters,
  starterContents,
  type StarterContentEntry,
  type StarterDefinition,
} from '@bravers/engine';

// OLG-203/204: 追加starter購入の価格とブースターの排出テーブル/天井state machineもengine側の
// 純粋関数(engine/src/boosterPack.ts)から取る。乱数(CSPRNG)そのものはserver側で用意する。
export {
  PACK_DEFINITION_ID,
  PACK_DEFINITION_VERSION,
  PACK_PITY_THRESHOLD,
  PACK_PRICE_BP,
  PACK_SLOT_COUNT,
  STARTER_PURCHASE_PRICE_BP,
  drawBoosterPack,
  type BoosterDrawResult,
  type DrawnPackSlot,
  type PackDrawStateName,
  type Rng,
} from '@bravers/engine';

// OLG-208〜210: NPCシングルカード店の価格表・上限・売却可否判定もengine側の純粋関数
// (engine/src/npcBuyback.ts)から取る。台帳へのtransaction整合はserver側の仕事。
export {
  ACCOUNT_DAILY_BUYBACK_CAP_BP,
  ACCOUNT_DAILY_ORACLE_BUYBACK_CAP,
  ACCOUNT_ORACLE_PURCHASE_CAP,
  ACCOUNT_ORACLE_PURCHASE_WINDOW_DAYS,
  GLOBAL_DAILY_BUYBACK_CAP_BP,
  NPC_MARKET_TARGET_STOCK,
  ONBOARDING_BOUND_OBTAINED_VIA,
  checkSellEligibility,
  npcBuybackQuoteForPrinting,
  npcMarketPurchaseQuoteForPrinting,
  planDailyStockAdjustment,
  planSystemSeedBatch,
  type DailyStockAdjustmentInput,
  type DailyStockAdjustmentPlan,
  type NpcBuybackQuote,
  type NpcMarketPurchaseQuote,
  type PlanSystemSeedBatchResult,
  type Rarity,
  type SellEligibilityInput,
  type SellIneligibleReason,
  type StockInstanceRef,
  type SystemSeedBatchInput,
  type SystemSeedBatchPlan,
  type SystemSeedBatchRejectReason,
} from '@bravers/engine';

// OLG-209残り: 毎日04:00 JST restock cronが「日次振り分け対象の全printingId」を列挙するための
// 唯一の情報源。ALL_CARDSは公開済みカードだけを含む(VALIDATED_CARDS.filter(isPublicCard))ため、
// 制作中カードをcronの対象へ漏らす心配がない。
export { ALL_CARDS } from '@bravers/engine';
import {
  MATCH_PLAYER_PROJECTION_VERSION,
  MATCH_SPECTATOR_PROJECTION_VERSION,
  MATCH_VIEWER_EVENT_VERSION,
  parseBattleCardId,
  parseMatchAction,
  parseMatchPlayerProjection,
  parseMatchSpectatorProjection,
  type BattleCardId,
  type MatchAction,
  type MatchCharacterProjection,
  type MatchId,
  type MatchPlayerBoardProjection,
  type MatchPlayerProjection,
  type MatchProjectionPlayerIndex,
  type MatchPublicCardProjection,
  type MatchRevision,
  type MatchSpectatorCharacterProjection,
  type MatchSpectatorPlayerBoardProjection,
  type MatchSpectatorProjection,
  type MatchTerminalProjection,
  type MatchViewerSeat,
} from '@bravers/protocol';

export { parseMatchAction } from '@bravers/protocol';
export { parseFormatVersionId } from '@bravers/engine';
export type { PlayerIndex } from '@bravers/engine';

export const ENGINE_BATTLE_ADAPTER_VERSION = 2 as const;
export const G1_NPC_POLICY_ID = 'search-v1-keep2' as const;
export const G1_NPC_PLAYER_DECK_ID = 'standard-0' as const;
export const G1_NPC_OPPONENT_DECK_ID = 'standard-1' as const;
export const HUMAN_PLAYER = 0 as const satisfies PlayerIndex;
export const NPC_PLAYER = 1 as const satisfies PlayerIndex;
export const MAX_NPC_ACTIONS_PER_TRANSITION = 512;

export type EngineBattleAdapterErrorCode =
  | 'BATTLE_SETUP_INVALID'
  | 'BATTLE_VERSION_MISMATCH'
  | 'BATTLE_FORMAT_UNKNOWN'
  | 'BATTLE_DECK_INVALID'
  | 'BATTLE_RUNTIME_INVALID'
  | 'BATTLE_ACTION_INVALID'
  | 'BATTLE_IDENTITY_INVALID'
  | 'BATTLE_NOT_HUMAN_TURN'
  /** OLG-301: PvP専用。actorAction系メソッドをNPC戦runtime(mode==='npc')へ呼んだ場合。 */
  | 'BATTLE_NOT_PVP_RUNTIME'
  /** OLG-301: PvPで手番でないseatがコマンドを送った場合。 */
  | 'BATTLE_NOT_ACTING_PLAYER_TURN'
  | 'BATTLE_ALREADY_FINISHED'
  | 'BATTLE_ENGINE_FAILURE'
  | 'BATTLE_NPC_WATCHDOG_EXCEEDED';

export class EngineBattleAdapterError extends Error {
  constructor(public readonly code: EngineBattleAdapterErrorCode) {
    super(code);
    this.name = 'EngineBattleAdapterError';
  }
}

export interface EngineBattleVersions {
  adapterVersion: typeof ENGINE_BATTLE_ADAPTER_VERSION;
  engineVersion: string;
  contentVersion: string;
  formatVersionId: string;
  npcPolicyId: typeof G1_NPC_POLICY_ID;
}

export interface CreateNpcBattleInput {
  seed: number;
  versions: EngineBattleVersions;
  decks: [DeckList, DeckList];
}

/**
 * OLG-301: PvP戦もNPC戦と同じdeck入力形（seed/versions/decks）を使う。両deckとも
 * 実プレイヤーの入力になる点だけがNPC戦と異なるため、別名の型として区別する。
 */
export type CreatePvpBattleInput = CreateNpcBattleInput;

export interface AuthoritativeBattleHeader extends EngineBattleVersions {
  seed: number;
  firstPlayer: PlayerIndex;
  firstPlayerFromSeed: true;
  /**
   * OLG-301で追加。'npc'は既存のNPC戦（player-1のみ実操作、player-2はNPC自動pump）、
   * 'pvp'は両player-1/player-2が実コマンドで手番を進める。既存永続化済みheaderは
   * 全てEngineBattleAdapter.create経由で'npc'として書かれているため後方互換は崩れない。
   */
  mode: 'npc' | 'pvp';
  /** pvpではどちらのseatも「人間」のためこの値に意味は無い。既定値HUMAN_PLAYERを保つ。 */
  humanPlayer: typeof HUMAN_PLAYER;
  /**
   * ターン開始時の任意能力を手動選択できるplayer。pvpはv1では両者とも自動解決のためnull
   * （既知の簡略化。手動選択UIの追加はOLG-303以降のスコープ）。
   */
  manualFor: typeof HUMAN_PLAYER | null;
  decks: [DeckList, DeckList];
}

export interface AppliedBattleStep {
  sequence: number;
  player: PlayerIndex;
  source: 'human' | 'npc';
  action: MatchAction;
  stateHash: string;
  identityHash: string;
  events: BattleEvent[];
}

export interface BattleCardIdentity {
  battleCardId: BattleCardId;
  printingId: string;
  owner: PlayerIndex;
}

export interface PlayerBattleCardLedger {
  deck: BattleCardIdentity[];
  hand: BattleCardIdentity[];
  trash: BattleCardIdentity[];
  ap: BattleCardIdentity[];
  characters: BattleCardIdentity[];
  equipment: Array<BattleCardIdentity | null>;
}

/** MatchDO内部だけで扱う全zoneのbattle-localカード個体台帳。 */
export interface BattleCardLedger {
  players: [PlayerBattleCardLedger, PlayerBattleCardLedger];
  field: BattleCardIdentity | null;
}

/**
 * MatchDO内部だけで扱う権威snapshot。
 * 相手hand/deck/rngStateを含むため、OLG-124のprojection前にwireへ出してはいけない。
 */
export interface AuthoritativeBattleSnapshot {
  header: AuthoritativeBattleHeader;
  /** createBattle直後・NPC先攻pump前に発生した、欠落のない初期event列。 */
  initialEvents: BattleEvent[];
  /** createBattle完了後・NPC先攻pump前のimmutableなID配置。復旧時に再採番しない。 */
  initialBattleCards: BattleCardLedger;
  initialIdentityHash: string;
  state: BattleState;
  battleCards: BattleCardLedger;
  steps: AppliedBattleStep[];
  currentStateHash: string;
  currentIdentityHash: string;
}

/** append-only step列とは別に毎commandで置換する、復旧照合用の現行checkpoint。 */
export interface AuthoritativeBattleCheckpoint {
  state: BattleState;
  battleCards: BattleCardLedger;
  stepCount: number;
  currentStateHash: string;
  currentIdentityHash: string;
}

export interface PlayerBattleProjectionInput {
  matchId: MatchId;
  viewerSeat: MatchViewerSeat;
  revision: MatchRevision;
  /** OLG-126のviewer-visible batch cursor。raw BattleState.eventSeqをwireへ出さない。 */
  eventSequence: number;
  contentVersion: string;
  formatVersionId: string;
  terminal: MatchTerminalProjection | null;
}

/** OLG-305 観戦者はseatを持たないため、viewerSeatを含まない。 */
export interface SpectatorBattleProjectionInput {
  matchId: MatchId;
  revision: MatchRevision;
  eventSequence: number;
  contentVersion: string;
  formatVersionId: string;
  terminal: MatchTerminalProjection | null;
}

/** OLG-125が永続化する再演可能な最小履歴。current snapshotは別途照合する。 */
export interface RestoreNpcBattleHistoryInput {
  header: AuthoritativeBattleHeader;
  initialBattleCards: BattleCardLedger;
  initialIdentityHash: string;
  steps: AppliedBattleStep[];
}

export interface NpcBattleStatus {
  phase: BattleState['phase'];
  turn: number;
  actingPlayer: PlayerIndex | null;
  winner: PlayerIndex | null;
  endReason: EndReason | null;
  stateHash: string;
  identityHash: string;
  appliedActions: number;
}

export interface NpcBattleResult {
  winner: PlayerIndex | null;
  endReason: EndReason;
  turns: number;
  finalStateHash: string;
  finalIdentityHash: string;
  appliedActions: number;
}

export interface AppliedBattleTransition {
  steps: AppliedBattleStep[];
  status: NpcBattleStatus;
}

/** current runtimeを変えずにSQLite commit可能な次状態を保持する。 */
export interface PreparedBattleTransition {
  nextRuntime: EngineBattleAdapter;
  transition: AppliedBattleTransition;
}

/** MatchDO永続化境界で使う、engine版と同じ決定論的JSON。 */
export function canonicalBattlePersistenceJson(value: unknown): string {
  return stableStringify(value);
}

function projectionPlayerForSeat(seat: MatchViewerSeat): MatchProjectionPlayerIndex {
  return seat === 'player-1' ? 0 : 1;
}

function publicCardProjection(card: BattleCardIdentity): MatchPublicCardProjection {
  return {
    battleCardId: card.battleCardId,
    printingId: card.printingId,
  };
}

function playerBoardProjection(
  checkpoint: AuthoritativeBattleCheckpoint,
  player: PlayerIndex,
  viewer: PlayerIndex,
): MatchPlayerBoardProjection {
  const state = checkpoint.state.players[player];
  const cards = checkpoint.battleCards.players[player];
  if (
    !state ||
    !cards ||
    cards.hand.length !== state.hand.length ||
    cards.deck.length !== state.deck.length ||
    cards.trash.length !== state.trash.length ||
    cards.ap.length !== state.ap.length ||
    cards.characters.length !== state.characters.length ||
    cards.equipment.length !== state.characters.length
  ) {
    throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
  }
  const characters: MatchCharacterProjection[] = state.characters.map((character, slot) => {
    const card = cards.characters[slot];
    const equipment = cards.equipment[slot] ?? null;
    if (
      !card ||
      card.printingId !== character.cardId ||
      equipment?.printingId !== (character.equipmentCardId ?? undefined)
    ) {
      throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
    }
    return {
      card: publicCardProjection(card),
      damage: character.damage,
      addedAttributes: [...character.addedAttributes],
      equipment: equipment ? publicCardProjection(equipment) : null,
    };
  });
  return {
    player,
    deckCount: cards.deck.length,
    hand: player === viewer
      ? { visibility: 'private', cards: cards.hand.map(publicCardProjection) }
      : { visibility: 'hidden', count: cards.hand.length },
    trash: cards.trash.map(publicCardProjection),
    apCount: cards.ap.length,
    characters,
    actorSlot: state.actorIndex,
    skillsUsedThisTurn: state.skillsUsedThisTurn,
    nextSkillCostDelta: state.nextSkillCostDelta,
    nextDrawDelta: state.nextDrawDelta,
    actorLockUntilTurn: state.actorLockUntilTurn,
    incomingDamageReduction: state.incomingDamageReduction
      ? { ...state.incomingDamageReduction }
      : null,
    chargedThisTurn: state.chargedThisTurn,
  };
}

/**
 * OLG-124 wire専用allowlist。authoritative snapshotをcloneして削る方式を禁止し、
 * viewerに公開してよい値だけを新しいobjectへ写す。
 */
export function createPlayerBattleProjection(
  checkpoint: AuthoritativeBattleCheckpoint,
  input: PlayerBattleProjectionInput,
): MatchPlayerProjection {
  // projectionは永続化済みcheckpointのtrust boundaryでもある。削除式redactionへ
  // 退化しないだけでなく、全zone/owner/printing/ID一意性のdriftを先にfail closedする。
  immutableCatalogFromLedger(checkpoint.state, checkpoint.battleCards);
  const viewer = projectionPlayerForSeat(input.viewerSeat) as PlayerIndex;
  const state = checkpoint.state;
  const cards = checkpoint.battleCards;
  let field: MatchPlayerProjection['field'] = null;
  if (state.field !== null || cards.field !== null) {
    if (
      !state.field ||
      !cards.field ||
      state.field.cardId !== cards.field.printingId ||
      state.field.owner !== cards.field.owner
    ) {
      throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
    }
    field = {
      ...publicCardProjection(cards.field),
      owner: cards.field.owner,
    };
  }
  const pendingAttack = state.pendingAttack
    ? {
        skillPrintingId: state.pendingAttack.skillId,
        value: state.pendingAttack.value,
        targeting: state.pendingAttack.targeting,
        ...(state.pendingAttack.chosenIndex === undefined
          ? {}
          : { chosenSlot: state.pendingAttack.chosenIndex }),
        noGuard: state.pendingAttack.noGuard,
        attackerSlot: state.pendingAttack.attackerChar,
        suppressRotate: state.pendingAttack.suppressRotate,
        guard: state.pendingAttack.guard
          ? {
              characterSlot: state.pendingAttack.guard.charIndex,
              value: state.pendingAttack.guard.value,
            }
          : null,
      }
    : null;
  const viewerLegalActions =
    input.terminal === null &&
    state.phase !== 'finished' &&
    actingPlayer(state) === viewer
      ? legalActions(state).map((action) =>
          matchActionFromEngineAction(state, cards, viewer, action))
      : [];
  const candidate: MatchPlayerProjection = {
    type: 'matchPlayerProjection',
    projectionVersion: MATCH_PLAYER_PROJECTION_VERSION,
    matchId: input.matchId,
    viewerSeat: input.viewerSeat,
    viewerPlayer: viewer,
    revision: input.revision,
    viewerEventVersion: MATCH_VIEWER_EVENT_VERSION,
    eventSequence: input.eventSequence,
    contentVersion: input.contentVersion,
    formatVersionId: input.formatVersionId,
    turn: state.turn,
    activePlayer: state.active,
    phase: state.phase,
    firstPlayer: state.firstPlayer,
    pendingAttack,
    field,
    players: [
      playerBoardProjection(checkpoint, 0, viewer),
      playerBoardProjection(checkpoint, 1, viewer),
    ],
    winner: state.winner,
    endReason: state.endReason,
    terminal: input.terminal,
    legalActions: viewerLegalActions,
  };
  const decoded = parseMatchPlayerProjection(candidate);
  if (!decoded) throw new EngineBattleAdapterError('BATTLE_RUNTIME_INVALID');
  return decoded;
}

function spectatorCardProjection(card: BattleCardIdentity): { printingId: string } {
  return { printingId: card.printingId };
}

function spectatorPlayerBoardProjection(
  checkpoint: AuthoritativeBattleCheckpoint,
  player: PlayerIndex,
): MatchSpectatorPlayerBoardProjection {
  const state = checkpoint.state.players[player];
  const cards = checkpoint.battleCards.players[player];
  if (
    !state ||
    !cards ||
    cards.hand.length !== state.hand.length ||
    cards.deck.length !== state.deck.length ||
    cards.trash.length !== state.trash.length ||
    cards.ap.length !== state.ap.length ||
    cards.characters.length !== state.characters.length ||
    cards.equipment.length !== state.characters.length
  ) {
    throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
  }
  const characters: MatchSpectatorCharacterProjection[] = state.characters.map(
    (character, slot) => {
      const card = cards.characters[slot];
      const equipment = cards.equipment[slot] ?? null;
      if (
        !card ||
        card.printingId !== character.cardId ||
        equipment?.printingId !== (character.equipmentCardId ?? undefined)
      ) {
        throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
      }
      return {
        card: spectatorCardProjection(card),
        damage: character.damage,
        addedAttributes: [...character.addedAttributes],
        equipment: equipment ? spectatorCardProjection(equipment) : null,
      };
    },
  );
  return {
    player,
    deckCount: cards.deck.length,
    // 観戦者はどちらのhandも常にhidden。相手/自分の区別が無いため一律count止まり。
    hand: { visibility: 'hidden', count: cards.hand.length },
    trash: cards.trash.map(spectatorCardProjection),
    apCount: cards.ap.length,
    characters,
    actorSlot: state.actorIndex,
    skillsUsedThisTurn: state.skillsUsedThisTurn,
    nextSkillCostDelta: state.nextSkillCostDelta,
    nextDrawDelta: state.nextDrawDelta,
    actorLockUntilTurn: state.actorLockUntilTurn,
    incomingDamageReduction: state.incomingDamageReduction
      ? { ...state.incomingDamageReduction }
      : null,
    chargedThisTurn: state.chargedThisTurn,
  };
}

/**
 * OLG-305 招待観戦専用allowlist。createPlayerBattleProjectionのredactionを流用せず、
 * battleCardId・hand内容・deck順をそもそも型として持たない別経路で組み立てる。
 * 観戦者はどちらのseatでもないため、viewerSeat/legalActionsを持たない。
 */
export function createSpectatorBattleProjection(
  checkpoint: AuthoritativeBattleCheckpoint,
  input: SpectatorBattleProjectionInput,
): MatchSpectatorProjection {
  // player projectionと同じtrust boundary検査。全zone/owner/printing/ID一意性のdriftを
  // 先にfail closedしてから、観戦者向けallowlistへ写す。
  immutableCatalogFromLedger(checkpoint.state, checkpoint.battleCards);
  const state = checkpoint.state;
  const cards = checkpoint.battleCards;
  let field: MatchSpectatorProjection['field'] = null;
  if (state.field !== null || cards.field !== null) {
    if (
      !state.field ||
      !cards.field ||
      state.field.cardId !== cards.field.printingId ||
      state.field.owner !== cards.field.owner
    ) {
      throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
    }
    field = {
      printingId: cards.field.printingId,
      owner: cards.field.owner,
    };
  }
  const pendingAttack = state.pendingAttack
    ? {
        skillPrintingId: state.pendingAttack.skillId,
        value: state.pendingAttack.value,
        targeting: state.pendingAttack.targeting,
        ...(state.pendingAttack.chosenIndex === undefined
          ? {}
          : { chosenSlot: state.pendingAttack.chosenIndex }),
        noGuard: state.pendingAttack.noGuard,
        attackerSlot: state.pendingAttack.attackerChar,
        suppressRotate: state.pendingAttack.suppressRotate,
        guard: state.pendingAttack.guard
          ? {
              characterSlot: state.pendingAttack.guard.charIndex,
              value: state.pendingAttack.guard.value,
            }
          : null,
      }
    : null;
  const candidate: MatchSpectatorProjection = {
    type: 'matchSpectatorProjection',
    projectionVersion: MATCH_SPECTATOR_PROJECTION_VERSION,
    matchId: input.matchId,
    revision: input.revision,
    viewerEventVersion: MATCH_VIEWER_EVENT_VERSION,
    eventSequence: input.eventSequence,
    contentVersion: input.contentVersion,
    formatVersionId: input.formatVersionId,
    turn: state.turn,
    activePlayer: state.active,
    phase: state.phase,
    firstPlayer: state.firstPlayer,
    pendingAttack,
    field,
    players: [
      spectatorPlayerBoardProjection(checkpoint, 0),
      spectatorPlayerBoardProjection(checkpoint, 1),
    ],
    winner: state.winner,
    endReason: state.endReason,
    terminal: input.terminal,
  };
  const decoded = parseMatchSpectatorProjection(candidate);
  if (!decoded) throw new EngineBattleAdapterError('BATTLE_RUNTIME_INVALID');
  return decoded;
}

const ENGINE_ACTION_KEYS: Record<BattleAction['type'], readonly string[]> = {
  playSkill: ['type', 'handIndex', 'healTargetIndex', 'targetIndex', 'usingIndex'],
  playCharacter: ['type', 'handIndex'],
  playEquipment: ['type', 'handIndex', 'targetIndex'],
  playField: ['type', 'handIndex'],
  turnStartAbility: ['type', 'charIndex'],
  skipTurnStart: ['type'],
  endPlay: ['type'],
  playGuard: ['type', 'handIndex'],
  pass: ['type'],
  charge: ['type', 'handIndex'],
  endTurn: ['type'],
};

const VERSION_KEYS = [
  'adapterVersion',
  'engineVersion',
  'contentVersion',
  'formatVersionId',
  'npcPolicyId',
] as const;

const HEADER_KEYS = [
  ...VERSION_KEYS,
  'seed',
  'firstPlayer',
  'firstPlayerFromSeed',
  'mode',
  'humanPlayer',
  'manualFor',
  'decks',
] as const;

const RESTORE_HISTORY_KEYS = [
  'header',
  'initialBattleCards',
  'initialIdentityHash',
  'steps',
] as const;

const APPLIED_STEP_KEYS = [
  'sequence',
  'player',
  'source',
  'action',
  'stateHash',
  'identityHash',
  'events',
] as const;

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
    required.every((key) => Object.hasOwn(value, key)) &&
    keys.every((key) => allowed.includes(key))
  );
}

function indexValue(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

/** engine-native actionのstrict decoder。adapter外へは返さない。 */
function parseInternalBattleAction(value: unknown): BattleAction | null {
  if (!plainObject(value) || typeof value.type !== 'string') return null;
  const type = value.type as BattleAction['type'];
  if (!Object.hasOwn(ENGINE_ACTION_KEYS, type)) return null;
  const allowed = ENGINE_ACTION_KEYS[type];

  switch (type) {
    case 'playSkill': {
      if (!exactKeys(value, allowed, ['type', 'handIndex']) || !indexValue(value.handIndex)) {
        return null;
      }
      for (const key of ['healTargetIndex', 'targetIndex', 'usingIndex'] as const) {
        if (Object.hasOwn(value, key) && !indexValue(value[key])) return null;
      }
      return {
        type,
        handIndex: value.handIndex,
        ...(Object.hasOwn(value, 'healTargetIndex')
          ? { healTargetIndex: value.healTargetIndex as number }
          : {}),
        ...(Object.hasOwn(value, 'targetIndex')
          ? { targetIndex: value.targetIndex as number }
          : {}),
        ...(Object.hasOwn(value, 'usingIndex')
          ? { usingIndex: value.usingIndex as number }
          : {}),
      };
    }
    case 'playCharacter':
    case 'playField':
    case 'playGuard':
    case 'charge':
      return exactKeys(value, allowed, ['type', 'handIndex']) && indexValue(value.handIndex)
        ? { type, handIndex: value.handIndex }
        : null;
    case 'playEquipment':
      return exactKeys(value, allowed, ['type', 'handIndex', 'targetIndex']) &&
        indexValue(value.handIndex) &&
        indexValue(value.targetIndex)
        ? { type, handIndex: value.handIndex, targetIndex: value.targetIndex }
        : null;
    case 'turnStartAbility':
      return exactKeys(value, allowed, ['type', 'charIndex']) && indexValue(value.charIndex)
        ? { type, charIndex: value.charIndex }
        : null;
    case 'skipTurnStart':
    case 'endPlay':
    case 'pass':
    case 'endTurn':
      return exactKeys(value, allowed, ['type']) ? { type } : null;
  }
}

function cloneDeck(deck: DeckList): DeckList {
  return {
    characterIds: [...deck.characterIds],
    cardIds: [...deck.cardIds],
  };
}

function cloneDecks(decks: [DeckList, DeckList]): [DeckList, DeckList] {
  return [cloneDeck(decks[0]), cloneDeck(decks[1])];
}

function validDeck(value: unknown): value is DeckList {
  return (
    plainObject(value) &&
    exactKeys(value, ['characterIds', 'cardIds'], ['characterIds', 'cardIds']) &&
    Array.isArray(value.characterIds) &&
    Array.isArray(value.cardIds) &&
    value.characterIds.every((id) => typeof id === 'string' && id.length > 0) &&
    value.cardIds.every((id) => typeof id === 'string' && id.length > 0)
  );
}

function validDeckPair(value: unknown): value is [DeckList, DeckList] {
  return Array.isArray(value) && value.length === 2 && validDeck(value[0]) && validDeck(value[1]);
}

function validSeed(seed: unknown): seed is number {
  return Number.isSafeInteger(seed) && Number(seed) >= 0 && Number(seed) <= 0xffff_ffff;
}

export type BattleCardIdGenerator = () => unknown;

function randomBattleCardId(): BattleCardId {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const parsed = parseBattleCardId(
    `bc_${[...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`,
  );
  if (!parsed) throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
  return parsed;
}

function createBattleCardIdentity(
  printingId: string,
  owner: PlayerIndex,
  generate: BattleCardIdGenerator,
  used: Set<BattleCardId>,
): BattleCardIdentity {
  let generated: unknown;
  try {
    generated = generate();
  } catch {
    throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
  }
  const battleCardId = parseBattleCardId(generated);
  if (!battleCardId || used.has(battleCardId)) {
    throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
  }
  used.add(battleCardId);
  return { battleCardId, printingId, owner };
}

function createBattleCardLedger(
  state: BattleState,
  generate: BattleCardIdGenerator,
): { ledger: BattleCardLedger; catalog: readonly BattleCardIdentity[] } {
  const used = new Set<BattleCardId>();
  const catalog: BattleCardIdentity[] = [];
  const create = (printingId: string, owner: PlayerIndex): BattleCardIdentity => {
    const identity = createBattleCardIdentity(printingId, owner, generate, used);
    catalog.push(Object.freeze({ ...identity }));
    return identity;
  };
  const players = ([0, 1] as const).map((player) => {
    const current = state.players[player];
    return {
      deck: current.deck.map((printingId) => create(printingId, player)),
      hand: current.hand.map((printingId) => create(printingId, player)),
      trash: current.trash.map((printingId) => create(printingId, player)),
      ap: current.ap.map((printingId) => create(printingId, player)),
      characters: current.characters.map((character) => create(character.cardId, player)),
      equipment: current.characters.map((character) =>
        character.equipmentCardId === null
          ? null
          : create(character.equipmentCardId, player)),
    } satisfies PlayerBattleCardLedger;
  }) as [PlayerBattleCardLedger, PlayerBattleCardLedger];
  const field = state.field === null
    ? null
    : create(state.field.cardId, state.field.owner);
  return { ledger: { players, field }, catalog: Object.freeze([...catalog]) };
}

const ARRAY_ZONES = ['deck', 'hand', 'trash', 'ap'] as const;
type BattleCardArrayZone = (typeof ARRAY_ZONES)[number];

function playerValue(value: unknown): value is PlayerIndex {
  return value === 0 || value === 1;
}

function arrayZoneValue(value: unknown): value is BattleCardArrayZone {
  return typeof value === 'string' && ARRAY_ZONES.includes(value as BattleCardArrayZone);
}

function validLocation(value: unknown): value is BattleCardLocation {
  if (!plainObject(value) || typeof value.type !== 'string') return false;
  if (value.type === 'array') {
    return exactKeys(value, ['type', 'player', 'zone', 'index'], ['type', 'player', 'zone', 'index']) &&
      playerValue(value.player) &&
      arrayZoneValue(value.zone) &&
      indexValue(value.index);
  }
  if (value.type === 'equipment') {
    return exactKeys(
      value,
      ['type', 'player', 'characterSlot'],
      ['type', 'player', 'characterSlot'],
    ) && playerValue(value.player) && indexValue(value.characterSlot);
  }
  return value.type === 'field' && exactKeys(value, ['type'], ['type']);
}

function arrayAt(
  ledger: BattleCardLedger,
  location: Extract<BattleCardLocation, { type: 'array' }>,
): BattleCardIdentity[] {
  return ledger.players[location.player][location.zone];
}

function takeCardAt(
  ledger: BattleCardLedger,
  location: BattleCardLocation,
): BattleCardIdentity {
  if (location.type === 'array') {
    const cards = arrayAt(ledger, location);
    if (location.index >= cards.length) {
      throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
    }
    return cards.splice(location.index, 1)[0]!;
  }
  if (location.type === 'equipment') {
    const equipment = ledger.players[location.player].equipment;
    if (location.characterSlot >= equipment.length || equipment[location.characterSlot] === null) {
      throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
    }
    const card = equipment[location.characterSlot]!;
    equipment[location.characterSlot] = null;
    return card;
  }
  if (ledger.field === null) {
    throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
  }
  const card = ledger.field;
  ledger.field = null;
  return card;
}

function putCardAt(
  ledger: BattleCardLedger,
  location: BattleCardLocation,
  card: BattleCardIdentity,
): void {
  if (location.type === 'array') {
    if (card.owner !== location.player) {
      throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
    }
    const cards = arrayAt(ledger, location);
    if (location.index > cards.length) {
      throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
    }
    cards.splice(location.index, 0, card);
    return;
  }
  if (location.type === 'equipment') {
    if (card.owner !== location.player) {
      throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
    }
    const equipment = ledger.players[location.player].equipment;
    if (location.characterSlot >= equipment.length || equipment[location.characterSlot] !== null) {
      throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
    }
    equipment[location.characterSlot] = card;
    return;
  }
  if (ledger.field !== null) {
    throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
  }
  ledger.field = card;
}

function applyBattleCardMutation(ledger: BattleCardLedger, mutation: BattleCardMutation): void {
  if (!plainObject(mutation) || typeof mutation.type !== 'string') {
    throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
  }
  if (mutation.type === 'swap') {
    if (
      !exactKeys(
        mutation,
        ['type', 'player', 'zone', 'leftIndex', 'rightIndex'],
        ['type', 'player', 'zone', 'leftIndex', 'rightIndex'],
      ) ||
      !playerValue(mutation.player) ||
      mutation.zone !== 'deck' ||
      !indexValue(mutation.leftIndex) ||
      !indexValue(mutation.rightIndex)
    ) {
      throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
    }
    const deck = ledger.players[mutation.player].deck;
    if (mutation.leftIndex >= deck.length || mutation.rightIndex >= deck.length) {
      throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
    }
    [deck[mutation.leftIndex], deck[mutation.rightIndex]] = [
      deck[mutation.rightIndex]!,
      deck[mutation.leftIndex]!,
    ];
    return;
  }
  if (
    mutation.type !== 'move' ||
    !exactKeys(
      mutation,
      ['type', 'printingId', 'from', 'to'],
      ['type', 'printingId', 'from', 'to'],
    ) ||
    typeof mutation.printingId !== 'string' ||
    mutation.printingId.length === 0 ||
    !validLocation(mutation.from) ||
    !validLocation(mutation.to)
  ) {
    throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
  }
  const card = takeCardAt(ledger, mutation.from);
  if (card.printingId !== mutation.printingId) {
    throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
  }
  putCardAt(ledger, mutation.to, card);
}

function ledgerCards(ledger: BattleCardLedger): BattleCardIdentity[] {
  const cards: BattleCardIdentity[] = [];
  for (const player of [0, 1] as const) {
    const current = ledger.players[player];
    cards.push(...current.deck, ...current.hand, ...current.trash, ...current.ap);
    cards.push(...current.characters);
    cards.push(...current.equipment.filter(
      (card): card is BattleCardIdentity => card !== null,
    ));
  }
  if (ledger.field) cards.push(ledger.field);
  return cards;
}

function sameCardList(cards: readonly BattleCardIdentity[], printingIds: readonly string[]): boolean {
  return cards.length === printingIds.length &&
    cards.every((card, index) => card.printingId === printingIds[index]);
}

function assertBattleCardLedger(
  state: BattleState,
  ledger: BattleCardLedger,
  catalog: readonly BattleCardIdentity[],
): void {
  if (
    !plainObject(ledger) ||
    !exactKeys(ledger, ['players', 'field'], ['players', 'field']) ||
    !Array.isArray(ledger.players) ||
    ledger.players.length !== 2 ||
    !Array.isArray(catalog)
  ) {
    throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
  }

  const expected = new Map<BattleCardId, BattleCardIdentity>();
  for (const card of catalog) {
    const battleCardId = parseBattleCardId(card?.battleCardId);
    if (
      !battleCardId ||
      typeof card.printingId !== 'string' ||
      card.printingId.length === 0 ||
      !playerValue(card.owner) ||
      expected.has(battleCardId)
    ) {
      throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
    }
    expected.set(battleCardId, card);
  }

  for (const player of [0, 1] as const) {
    const cards = ledger.players[player];
    const current = state.players[player];
    if (
      !plainObject(cards) ||
      !exactKeys(
        cards,
        ['deck', 'hand', 'trash', 'ap', 'characters', 'equipment'],
        ['deck', 'hand', 'trash', 'ap', 'characters', 'equipment'],
      ) ||
      !Array.isArray(cards.deck) ||
      !Array.isArray(cards.hand) ||
      !Array.isArray(cards.trash) ||
      !Array.isArray(cards.ap) ||
      !Array.isArray(cards.characters) ||
      !Array.isArray(cards.equipment) ||
      !sameCardList(cards.deck, current.deck) ||
      !sameCardList(cards.hand, current.hand) ||
      !sameCardList(cards.trash, current.trash) ||
      !sameCardList(cards.ap, current.ap) ||
      !sameCardList(cards.characters, current.characters.map((character) => character.cardId)) ||
      cards.equipment.length !== current.characters.length ||
      [
        ...cards.deck,
        ...cards.hand,
        ...cards.trash,
        ...cards.ap,
        ...cards.characters,
        ...cards.equipment.filter(
          (card): card is BattleCardIdentity => card !== null,
        ),
      ].some((card) => card.owner !== player) ||
      cards.equipment.some(
        (card, slot) => card?.printingId !== (current.characters[slot]?.equipmentCardId ?? undefined),
      )
    ) {
      throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
    }
  }
  if (
    (ledger.field === null) !== (state.field === null) ||
    (ledger.field !== null &&
      (ledger.field.printingId !== state.field?.cardId || ledger.field.owner !== state.field.owner))
  ) {
    throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
  }

  const seen = new Set<BattleCardId>();
  for (const card of ledgerCards(ledger)) {
    const battleCardId = parseBattleCardId(card?.battleCardId);
    const original = battleCardId ? expected.get(battleCardId) : undefined;
    if (
      !battleCardId ||
      !original ||
      seen.has(battleCardId) ||
      card.printingId !== original.printingId ||
      card.owner !== original.owner
    ) {
      throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
    }
    seen.add(battleCardId);
  }
  if (seen.size !== expected.size) {
    throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
  }
}

function battleCardIdentityHash(ledger: BattleCardLedger): string {
  return `i1-${fingerprintOf(ledger)}`;
}

function immutableCatalogFromLedger(
  state: BattleState,
  ledger: BattleCardLedger,
): readonly BattleCardIdentity[] {
  try {
    const catalog = Object.freeze(
      ledgerCards(ledger).map((card) => Object.freeze({ ...card })),
    );
    assertBattleCardLedger(state, ledger, catalog);
    return catalog;
  } catch {
    throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
  }
}

function validateVersionValues(versions: EngineBattleVersions): void {
  if (!plainObject(versions)) throw new EngineBattleAdapterError('BATTLE_SETUP_INVALID');
  if (
    versions.adapterVersion !== ENGINE_BATTLE_ADAPTER_VERSION ||
    versions.engineVersion !== ENGINE_VERSION ||
    versions.contentVersion !== CONTENT_VERSION ||
    versions.npcPolicyId !== G1_NPC_POLICY_ID
  ) {
    throw new EngineBattleAdapterError('BATTLE_VERSION_MISMATCH');
  }
  if (typeof versions.formatVersionId !== 'string') {
    throw new EngineBattleAdapterError('BATTLE_SETUP_INVALID');
  }
}

function validateCreateVersions(versions: EngineBattleVersions): void {
  if (!plainObject(versions) || !exactKeys(versions, VERSION_KEYS, VERSION_KEYS)) {
    throw new EngineBattleAdapterError('BATTLE_SETUP_INVALID');
  }
  validateVersionValues(versions);
}

function exactLegalEngineAction(state: BattleState, raw: unknown): BattleAction | null {
  let cloned: unknown;
  try {
    cloned = structuredClone(raw);
  } catch {
    return null;
  }
  const parsed = parseInternalBattleAction(cloned);
  if (!parsed) return null;
  const identity = stableStringify(parsed);
  return legalActions(state).find((candidate) => stableStringify(candidate) === identity) ?? null;
}

function handIndexForBattleCard(
  state: BattleState,
  battleCards: BattleCardLedger,
  player: PlayerIndex,
  battleCardId: BattleCardId,
): number | null {
  const matches: number[] = [];
  battleCards.players[player].hand.forEach((card, index) => {
    if (card.battleCardId === battleCardId) matches.push(index);
  });
  if (matches.length !== 1) return null;
  const index = matches[0]!;
  return state.players[player].hand[index] ===
    battleCards.players[player].hand[index]?.printingId
    ? index
    : null;
}

function engineActionFromMatchAction(
  state: BattleState,
  battleCards: BattleCardLedger,
  player: PlayerIndex,
  action: MatchAction,
): BattleAction | null {
  const handIndex = 'battleCardId' in action
    ? handIndexForBattleCard(state, battleCards, player, action.battleCardId)
    : null;
  switch (action.type) {
    case 'playSkill':
      return handIndex === null
        ? null
        : {
            type: action.type,
            handIndex,
            ...(action.healTargetSlot === undefined
              ? {}
              : { healTargetIndex: action.healTargetSlot }),
            ...(action.targetSlot === undefined ? {} : { targetIndex: action.targetSlot }),
            ...(action.usingCharacterSlot === undefined
              ? {}
              : { usingIndex: action.usingCharacterSlot }),
          };
    case 'playCharacter':
    case 'playField':
    case 'playGuard':
    case 'charge':
      return handIndex === null ? null : { type: action.type, handIndex };
    case 'playEquipment':
      return handIndex === null
        ? null
        : {
            type: action.type,
            handIndex,
            targetIndex: action.targetCharacterSlot,
          };
    case 'turnStartAbility':
      return { type: action.type, charIndex: action.characterSlot };
    case 'skipTurnStart':
    case 'endPlay':
    case 'pass':
    case 'endTurn':
      return { type: action.type };
  }
}

/** engine-native actionを現在の全zone台帳からstable MatchActionへ変換する内部bridge。 */
export function matchActionFromEngineAction(
  state: BattleState,
  battleCards: BattleCardLedger,
  player: PlayerIndex,
  rawAction: unknown,
): MatchAction {
  if (!playerValue(player)) {
    throw new EngineBattleAdapterError('BATTLE_ACTION_INVALID');
  }
  try {
    assertBattleCardLedger(
      state,
      battleCards,
      ledgerCards(battleCards).map((card) => Object.freeze({ ...card })),
    );
  } catch {
    throw new EngineBattleAdapterError('BATTLE_ACTION_INVALID');
  }
  const action = parseInternalBattleAction(rawAction);
  if (!action) throw new EngineBattleAdapterError('BATTLE_ACTION_INVALID');
  const cardAt = (handIndex: number): BattleCardIdentity => {
    const card = battleCards.players[player]?.hand[handIndex];
    if (
      !card ||
      card.owner !== player ||
      parseBattleCardId(card.battleCardId) === null ||
      state.players[player]?.hand[handIndex] !== card.printingId
    ) {
      throw new EngineBattleAdapterError('BATTLE_ACTION_INVALID');
    }
    return card;
  };
  switch (action.type) {
    case 'playSkill':
      return {
        type: action.type,
        battleCardId: cardAt(action.handIndex).battleCardId,
        ...(action.healTargetIndex === undefined
          ? {}
          : { healTargetSlot: action.healTargetIndex }),
        ...(action.targetIndex === undefined ? {} : { targetSlot: action.targetIndex }),
        ...(action.usingIndex === undefined
          ? {}
          : { usingCharacterSlot: action.usingIndex }),
      };
    case 'playCharacter':
    case 'playField':
    case 'playGuard':
    case 'charge':
      return { type: action.type, battleCardId: cardAt(action.handIndex).battleCardId };
    case 'playEquipment':
      return {
        type: action.type,
        battleCardId: cardAt(action.handIndex).battleCardId,
        targetCharacterSlot: action.targetIndex,
      };
    case 'turnStartAbility':
      return { type: action.type, characterSlot: action.charIndex };
    case 'skipTurnStart':
    case 'endPlay':
    case 'pass':
    case 'endTurn':
      return { type: action.type };
  }
}

function exactLegalMatchAction(
  state: BattleState,
  battleCards: BattleCardLedger,
  player: PlayerIndex,
  raw: unknown,
): { matchAction: MatchAction; engineAction: BattleAction } | null {
  let cloned: unknown;
  try {
    cloned = structuredClone(raw);
  } catch {
    return null;
  }
  const matchAction = parseMatchAction(cloned);
  if (!matchAction) return null;
  const engineAction = engineActionFromMatchAction(state, battleCards, player, matchAction);
  if (!engineAction) return null;
  const identity = stableStringify(engineAction);
  const legal = legalActions(state).find(
    (candidate) => stableStringify(candidate) === identity,
  );
  return legal ? { matchAction, engineAction: legal } : null;
}

function eventsSince(state: BattleState, previousSequence: number): BattleEvent[] {
  if (
    !Number.isSafeInteger(previousSequence) ||
    previousSequence < 0 ||
    !Number.isSafeInteger(state.eventSeq) ||
    state.eventSeq < previousSequence ||
    !Array.isArray(state.events)
  ) {
    throw new EngineBattleAdapterError('BATTLE_ENGINE_FAILURE');
  }
  const count = state.eventSeq - previousSequence;
  if (count === 0) return [];
  // engineは直近300件だけをstateに保持する。1 actionの増分がそれを越えた場合、
  // 不完全なevent列を成功として返さずtrial全体をrollbackする。
  if (count > state.events.length) {
    throw new EngineBattleAdapterError('BATTLE_ENGINE_FAILURE');
  }
  return structuredClone(state.events.slice(-count));
}

function completeInitialEvents(state: BattleState): BattleEvent[] {
  if (
    !Number.isSafeInteger(state.eventSeq) ||
    state.eventSeq < 0 ||
    !Array.isArray(state.events) ||
    state.eventSeq !== state.events.length
  ) {
    throw new EngineBattleAdapterError('BATTLE_ENGINE_FAILURE');
  }
  return structuredClone(state.events);
}

function statusOf(
  state: BattleState,
  battleCards: BattleCardLedger,
  steps: readonly AppliedBattleStep[],
): NpcBattleStatus {
  return {
    phase: state.phase,
    turn: state.turn,
    actingPlayer: state.phase === 'finished' ? null : actingPlayer(state),
    winner: state.winner,
    endReason: state.endReason,
    stateHash: stateHash(state),
    identityHash: battleCardIdentityHash(battleCards),
    appliedActions: steps.length,
  };
}

function currentVersions(formatId: string): EngineBattleVersions {
  return {
    adapterVersion: ENGINE_BATTLE_ADAPTER_VERSION,
    engineVersion: ENGINE_VERSION,
    contentVersion: CONTENT_VERSION,
    formatVersionId: formatId,
    npcPolicyId: G1_NPC_POLICY_ID,
  };
}

/** G1固定fixture。browserからdeck/seed/versionを受け取らずserver側だけで組み立てる。 */
export function g1NpcBattleInput(seed: number): CreateNpcBattleInput {
  if (!validSeed(seed)) throw new EngineBattleAdapterError('BATTLE_SETUP_INVALID');
  const standard = sampleArchetypeDecks();
  const human = standard[0]?.deck;
  const npc = standard[1]?.deck;
  if (!human || !npc) throw new EngineBattleAdapterError('BATTLE_SETUP_INVALID');
  return {
    seed,
    versions: currentVersions(formatVersionId(DEFAULT_FORMAT)),
    decks: [cloneDeck(human), cloneDeck(npc)],
  };
}

/**
 * OLG-301: PvP起動時にMatchDO側(RoomCoordinatorDO想定の呼び出し元)で使うversion情報。
 * g1NpcBattleInputと同じDEFAULT_FORMAT/engine/content versionを使うため、npc/pvpどちらの
 * lifecycle行もlifecycleVersionsMatchで同じ形式のversion列として扱える。
 */
export function currentEngineBattleVersions(): EngineBattleVersions {
  return currentVersions(formatVersionId(DEFAULT_FORMAT));
}

/**
 * engine公開APIだけを使うMatchDO内部runtime。
 * 毎actionをcloneへ適用し、NPC pump全体が成功した時だけ権威stateを差し替える。
 */
export class EngineBattleAdapter {
  private constructor(
    private headerValue: AuthoritativeBattleHeader,
    private initialEventsValue: BattleEvent[],
    private readonly initialBattleCardsValue: BattleCardLedger,
    private readonly initialIdentityHashValue: string,
    private stateValue: BattleState,
    private battleCardsValue: BattleCardLedger,
    private readonly battleCardCatalogValue: readonly BattleCardIdentity[],
    private stepsValue: AppliedBattleStep[],
    // OLG-301: 既定'npc'。既存呼び出し（create/restoreFromHistory/prepareHumanAction内部の
    // fork）は本引数を渡さないため挙動は一切変わらない。'pvp'はcreatePvp/prepareActorAction
    // だけが明示的に渡す。
    private readonly modeValue: 'npc' | 'pvp' = 'npc',
  ) {}

  static create(
    input: CreateNpcBattleInput,
    generateBattleCardId: BattleCardIdGenerator = randomBattleCardId,
  ): EngineBattleAdapter {
    if (
      !plainObject(input) ||
      !exactKeys(input, ['seed', 'versions', 'decks'], ['seed', 'versions', 'decks']) ||
      !validSeed(input.seed) ||
      !validDeckPair(input.decks)
    ) {
      throw new EngineBattleAdapterError('BATTLE_SETUP_INVALID');
    }
    validateCreateVersions(input.versions);
    const format = formatByVersionId(input.versions.formatVersionId);
    if (!format) throw new EngineBattleAdapterError('BATTLE_FORMAT_UNKNOWN');
    if (formatVersionId(format) !== input.versions.formatVersionId) {
      throw new EngineBattleAdapterError('BATTLE_VERSION_MISMATCH');
    }

    const decks = cloneDecks(input.decks);
    let decksAreLegal = false;
    try {
      decksAreLegal = decks.every((deck) => checkDeckForMatchStart(deck, format).legal);
    } catch {
      decksAreLegal = false;
    }
    if (!decksAreLegal) {
      throw new EngineBattleAdapterError('BATTLE_DECK_INVALID');
    }

    let state: BattleState;
    try {
      state = createBattle(decks, input.seed, {
        format,
        manualFor: HUMAN_PLAYER,
      });
    } catch {
      throw new EngineBattleAdapterError('BATTLE_ENGINE_FAILURE');
    }
    const header: AuthoritativeBattleHeader = {
      ...input.versions,
      seed: input.seed,
      firstPlayer: state.firstPlayer,
      firstPlayerFromSeed: true,
      mode: 'npc',
      humanPlayer: HUMAN_PLAYER,
      manualFor: HUMAN_PLAYER,
      decks: cloneDecks(decks),
    };
    const initialEvents = completeInitialEvents(state);
    const { ledger, catalog } = createBattleCardLedger(state, generateBattleCardId);
    assertBattleCardLedger(state, ledger, catalog);
    const initialBattleCards = structuredClone(ledger);
    const initialIdentityHash = battleCardIdentityHash(initialBattleCards);
    const adapter = new EngineBattleAdapter(
      header,
      initialEvents,
      initialBattleCards,
      initialIdentityHash,
      state,
      ledger,
      catalog,
      [],
    );
    adapter.pumpNpcIntoAuthoritativeState();
    return adapter;
  }

  /**
   * OLG-301: PvP戦専用の起動経路。NPC専用の`create`は無改修のまま残し、こちらは
   * 両player-1/player-2とも実プレイヤーのdeckを受け取り、NPC pumpを一切行わずに
   * 「両者とも実コマンド待ち」のruntimeを返す。
   */
  static createPvp(
    input: CreatePvpBattleInput,
    generateBattleCardId: BattleCardIdGenerator = randomBattleCardId,
  ): EngineBattleAdapter {
    if (
      !plainObject(input) ||
      !exactKeys(input, ['seed', 'versions', 'decks'], ['seed', 'versions', 'decks']) ||
      !validSeed(input.seed) ||
      !validDeckPair(input.decks)
    ) {
      throw new EngineBattleAdapterError('BATTLE_SETUP_INVALID');
    }
    validateCreateVersions(input.versions);
    const format = formatByVersionId(input.versions.formatVersionId);
    if (!format) throw new EngineBattleAdapterError('BATTLE_FORMAT_UNKNOWN');
    if (formatVersionId(format) !== input.versions.formatVersionId) {
      throw new EngineBattleAdapterError('BATTLE_VERSION_MISMATCH');
    }

    const decks = cloneDecks(input.decks);
    let decksAreLegal = false;
    try {
      decksAreLegal = decks.every((deck) => checkDeckForMatchStart(deck, format).legal);
    } catch {
      decksAreLegal = false;
    }
    if (!decksAreLegal) {
      throw new EngineBattleAdapterError('BATTLE_DECK_INVALID');
    }

    let state: BattleState;
    try {
      // PvPは両者とも実プレイヤーのため、NPC戦のmanualFor: HUMAN_PLAYER
      // （player-1だけがターン開始能力を手動選択できる）を適用しない。両者とも
      // ターン開始能力は自動解決する（v1の既知の簡略化。手動選択UIはOLG-303以降）。
      state = createBattle(decks, input.seed, { format });
    } catch {
      throw new EngineBattleAdapterError('BATTLE_ENGINE_FAILURE');
    }
    const header: AuthoritativeBattleHeader = {
      ...input.versions,
      seed: input.seed,
      firstPlayer: state.firstPlayer,
      firstPlayerFromSeed: true,
      mode: 'pvp',
      humanPlayer: HUMAN_PLAYER,
      manualFor: null,
      decks: cloneDecks(decks),
    };
    const initialEvents = completeInitialEvents(state);
    const { ledger, catalog } = createBattleCardLedger(state, generateBattleCardId);
    assertBattleCardLedger(state, ledger, catalog);
    const initialBattleCards = structuredClone(ledger);
    const initialIdentityHash = battleCardIdentityHash(initialBattleCards);
    // NPC pump不要: 両player-1/player-2とも実コマンド待ちのままruntimeを返す。
    return new EngineBattleAdapter(
      header,
      initialEvents,
      initialBattleCards,
      initialIdentityHash,
      state,
      ledger,
      catalog,
      [],
      'pvp',
    );
  }

  /**
   * 初期ID配置とstable stepからruntimeを再演する。CSPRNG再採番と自動NPC pumpは行わない。
   * OLG-125ではこの結果を同一transactionのcurrent snapshot/hashと照合してから復旧する。
   *
   * OLG-301: NPC戦(mode==='npc')・PvP戦(mode==='pvp')の両対応。分岐点はcreatePvp/
   * assertRuntimeと同じ3点だけ: ①manualFor(npcはHUMAN_PLAYER固定、pvpはnull固定)、
   * ②step再演時のsource/player対応(npcはhuman→HUMAN_PLAYER/npc→NPC_PLAYERの固定対応、
   * pvpは両player-1/player-2ともsource:'human'で player は自由)、③再演後の手番検査
   * (npcはNPC自動pumpを含む1 transactionなので必ずhuman側の手番か終局で止まる。
   * pvpは自動pumpが無いためどちらの手番で止まっても正当)。それ以外の検査は従来通り
   * 両modeで共通(mode別に分けるとNPC戦の既存挙動が変わるリスクがあるため最小差分に留める)。
   */
  static restoreFromHistory(rawInput: unknown): EngineBattleAdapter {
    let input: RestoreNpcBattleHistoryInput;
    try {
      input = structuredClone(rawInput) as RestoreNpcBattleHistoryInput;
    } catch {
      throw new EngineBattleAdapterError('BATTLE_RUNTIME_INVALID');
    }
    if (
      !plainObject(input) ||
      !exactKeys(input, RESTORE_HISTORY_KEYS, RESTORE_HISTORY_KEYS) ||
      !plainObject(input.header) ||
      !exactKeys(input.header, HEADER_KEYS, HEADER_KEYS) ||
      !Array.isArray(input.steps) ||
      typeof input.initialIdentityHash !== 'string'
    ) {
      throw new EngineBattleAdapterError('BATTLE_RUNTIME_INVALID');
    }
    try {
      validateVersionValues(input.header);
    } catch {
      throw new EngineBattleAdapterError('BATTLE_RUNTIME_INVALID');
    }
    const isPvp = input.header.mode === 'pvp';
    if (
      !validSeed(input.header.seed) ||
      !validDeckPair(input.header.decks) ||
      (input.header.mode !== 'npc' && !isPvp) ||
      input.header.humanPlayer !== HUMAN_PLAYER ||
      (isPvp ? input.header.manualFor !== null : input.header.manualFor !== HUMAN_PLAYER) ||
      input.header.firstPlayerFromSeed !== true
    ) {
      throw new EngineBattleAdapterError('BATTLE_RUNTIME_INVALID');
    }
    const format = formatByVersionId(input.header.formatVersionId);
    if (!format || formatVersionId(format) !== input.header.formatVersionId) {
      throw new EngineBattleAdapterError('BATTLE_RUNTIME_INVALID');
    }

    let state: BattleState;
    try {
      state = createBattle(
        cloneDecks(input.header.decks),
        input.header.seed,
        isPvp ? { format } : { format, manualFor: HUMAN_PLAYER },
      );
    } catch {
      throw new EngineBattleAdapterError('BATTLE_RUNTIME_INVALID');
    }
    if (state.firstPlayer !== input.header.firstPlayer) {
      throw new EngineBattleAdapterError('BATTLE_RUNTIME_INVALID');
    }
    const initialBattleCards = structuredClone(input.initialBattleCards);
    const catalog = immutableCatalogFromLedger(state, initialBattleCards);
    if (battleCardIdentityHash(initialBattleCards) !== input.initialIdentityHash) {
      throw new EngineBattleAdapterError('BATTLE_IDENTITY_INVALID');
    }
    const adapter = new EngineBattleAdapter(
      structuredClone(input.header),
      completeInitialEvents(state),
      structuredClone(initialBattleCards),
      input.initialIdentityHash,
      state,
      structuredClone(initialBattleCards),
      catalog,
      [],
      isPvp ? 'pvp' : 'npc',
    );

    for (const [sequence, expected] of input.steps.entries()) {
      if (
        !plainObject(expected) ||
        !exactKeys(expected, APPLIED_STEP_KEYS, APPLIED_STEP_KEYS) ||
        expected.sequence !== sequence ||
        !playerValue(expected.player) ||
        (expected.source !== 'human' && expected.source !== 'npc') ||
        (isPvp
          ? expected.source !== 'human'
          : (expected.source === 'human' && expected.player !== HUMAN_PLAYER) ||
            (expected.source === 'npc' && expected.player !== NPC_PLAYER)) ||
        typeof expected.stateHash !== 'string' ||
        typeof expected.identityHash !== 'string' ||
        !Array.isArray(expected.events) ||
        state.phase === 'finished' ||
        actingPlayer(state) !== expected.player
      ) {
        throw new EngineBattleAdapterError('BATTLE_RUNTIME_INVALID');
      }
      const resolved = exactLegalMatchAction(
        state,
        adapter.battleCardsValue,
        expected.player,
        expected.action,
      );
      if (!resolved) throw new EngineBattleAdapterError('BATTLE_RUNTIME_INVALID');
      adapter.applyStep(
        state,
        adapter.battleCardsValue,
        adapter.stepsValue,
        expected.player,
        expected.source,
        resolved.matchAction,
        resolved.engineAction,
      );
      const actual = adapter.stepsValue[sequence];
      if (!actual || stableStringify(actual) !== stableStringify(expected)) {
        throw new EngineBattleAdapterError('BATTLE_RUNTIME_INVALID');
      }
    }
    // create/applyはNPC pump全体を1 transactionに含めるため、途中prefixは復旧点にならない
    // (npc戦だけの制約。pvpはNPC自動pumpが無いためどちらの手番で止まっても正当)。
    if (!isPvp && state.phase !== 'finished' && actingPlayer(state) !== HUMAN_PLAYER) {
      throw new EngineBattleAdapterError('BATTLE_RUNTIME_INVALID');
    }
    adapter.assertRuntime();
    return adapter;
  }

  applyHumanAction(rawAction: unknown): AppliedBattleTransition {
    this.assertRuntime();
    // OLG-301: NPC戦専用。pvp runtimeへ誤って呼ぶとNPC自動pumpがplayer-2の手番を
    // 代打ちしてしまうため、ここでfail closedにする（PvPはapplyActorActionを使う）。
    if (this.modeValue !== 'npc') {
      throw new EngineBattleAdapterError('BATTLE_RUNTIME_INVALID');
    }
    if (this.stateValue.phase === 'finished') {
      throw new EngineBattleAdapterError('BATTLE_ALREADY_FINISHED');
    }
    if (actingPlayer(this.stateValue) !== HUMAN_PLAYER) {
      throw new EngineBattleAdapterError('BATTLE_NOT_HUMAN_TURN');
    }
    const action = exactLegalMatchAction(
      this.stateValue,
      this.battleCardsValue,
      HUMAN_PLAYER,
      rawAction,
    );
    if (!action) throw new EngineBattleAdapterError('BATTLE_ACTION_INVALID');

    const trialState = structuredClone(this.stateValue);
    const trialBattleCards = structuredClone(this.battleCardsValue);
    // 過去stepはappend-onlyで再変更しないため、配列だけをforkする。
    const trialSteps = this.stepsValue.slice();
    const firstNewStep = trialSteps.length;
    let preparedTransition: AppliedBattleTransition;
    try {
      this.applyStep(
        trialState,
        trialBattleCards,
        trialSteps,
        HUMAN_PLAYER,
        'human',
        action.matchAction,
        action.engineAction,
      );
      this.pumpNpc(trialState, trialBattleCards, trialSteps);
      preparedTransition = {
        steps: structuredClone(trialSteps.slice(firstNewStep)),
        status: statusOf(trialState, trialBattleCards, trialSteps),
      };
    } catch (error) {
      if (error instanceof EngineBattleAdapterError) throw error;
      throw new EngineBattleAdapterError('BATTLE_ENGINE_FAILURE');
    }

    this.stateValue = trialState;
    this.battleCardsValue = trialBattleCards;
    this.stepsValue = trialSteps;
    return preparedTransition;
  }

  /** SQLite commit前の試行用。返したruntimeだけを変更し、thisは完全に不変に保つ。 */
  prepareHumanAction(rawAction: unknown): PreparedBattleTransition {
    this.assertRuntime();
    // applyHumanAction自身がstate/cards/stepsをcloneしてから変更するため、fork作成時は
    // 読み取り専用参照を共有する。履歴全体の二重cloneを避けつつcurrentは不変のまま保つ。
    const nextRuntime = new EngineBattleAdapter(
      this.headerValue,
      this.initialEventsValue,
      this.initialBattleCardsValue,
      this.initialIdentityHashValue,
      this.stateValue,
      this.battleCardsValue,
      this.battleCardCatalogValue,
      this.stepsValue,
    );
    return {
      nextRuntime,
      transition: nextRuntime.applyHumanAction(rawAction),
    };
  }

  /**
   * OLG-301: PvP専用。NPC pumpを行わず、actingSeatPlayerが現在の手番と一致する場合だけ
   * commandを適用する。mode!=='pvp'のruntimeへ呼ぶとBATTLE_NOT_PVP_RUNTIMEでfail closedする。
   */
  applyActorAction(actingSeatPlayer: PlayerIndex, rawAction: unknown): AppliedBattleTransition {
    this.assertRuntime();
    if (this.modeValue !== 'pvp') {
      throw new EngineBattleAdapterError('BATTLE_NOT_PVP_RUNTIME');
    }
    if (this.stateValue.phase === 'finished') {
      throw new EngineBattleAdapterError('BATTLE_ALREADY_FINISHED');
    }
    if (!playerValue(actingSeatPlayer) || actingPlayer(this.stateValue) !== actingSeatPlayer) {
      throw new EngineBattleAdapterError('BATTLE_NOT_ACTING_PLAYER_TURN');
    }
    const action = exactLegalMatchAction(
      this.stateValue,
      this.battleCardsValue,
      actingSeatPlayer,
      rawAction,
    );
    if (!action) throw new EngineBattleAdapterError('BATTLE_ACTION_INVALID');

    const trialState = structuredClone(this.stateValue);
    const trialBattleCards = structuredClone(this.battleCardsValue);
    // 過去stepはappend-onlyで再変更しないため、配列だけをforkする。
    const trialSteps = this.stepsValue.slice();
    const firstNewStep = trialSteps.length;
    let preparedTransition: AppliedBattleTransition;
    try {
      // PvPは両者とも実プレイヤーのためNPC pumpを行わない。相手の手番はそのまま
      // 「相手のcommand待ち」の状態でruntimeを返す。
      this.applyStep(
        trialState,
        trialBattleCards,
        trialSteps,
        actingSeatPlayer,
        'human',
        action.matchAction,
        action.engineAction,
      );
      preparedTransition = {
        steps: structuredClone(trialSteps.slice(firstNewStep)),
        status: statusOf(trialState, trialBattleCards, trialSteps),
      };
    } catch (error) {
      if (error instanceof EngineBattleAdapterError) throw error;
      throw new EngineBattleAdapterError('BATTLE_ENGINE_FAILURE');
    }

    this.stateValue = trialState;
    this.battleCardsValue = trialBattleCards;
    this.stepsValue = trialSteps;
    return preparedTransition;
  }

  /** SQLite commit前の試行用。返したruntimeだけを変更し、thisは完全に不変に保つ（PvP版）。 */
  prepareActorAction(
    actingSeatPlayer: PlayerIndex,
    rawAction: unknown,
  ): PreparedBattleTransition {
    this.assertRuntime();
    const nextRuntime = new EngineBattleAdapter(
      this.headerValue,
      this.initialEventsValue,
      this.initialBattleCardsValue,
      this.initialIdentityHashValue,
      this.stateValue,
      this.battleCardsValue,
      this.battleCardCatalogValue,
      this.stepsValue,
      this.modeValue,
    );
    return {
      nextRuntime,
      transition: nextRuntime.applyActorAction(actingSeatPlayer, rawAction),
    };
  }

  authoritativeCheckpoint(): AuthoritativeBattleCheckpoint {
    this.assertRuntime();
    return structuredClone({
      state: this.stateValue,
      battleCards: this.battleCardsValue,
      stepCount: this.stepsValue.length,
      currentStateHash: stateHash(this.stateValue),
      currentIdentityHash: battleCardIdentityHash(this.battleCardsValue),
    });
  }

  authoritativeSnapshot(): AuthoritativeBattleSnapshot {
    this.assertRuntime();
    return structuredClone({
      header: this.headerValue,
      initialEvents: this.initialEventsValue,
      initialBattleCards: this.initialBattleCardsValue,
      initialIdentityHash: this.initialIdentityHashValue,
      state: this.stateValue,
      battleCards: this.battleCardsValue,
      steps: this.stepsValue,
      currentStateHash: stateHash(this.stateValue),
      currentIdentityHash: battleCardIdentityHash(this.battleCardsValue),
    });
  }

  status(): NpcBattleStatus {
    this.assertRuntime();
    return statusOf(this.stateValue, this.battleCardsValue, this.stepsValue);
  }

  /** player command単位のrevision。NPC pump内のstep数とは分離する。 */
  commandRevision(): number {
    this.assertRuntime();
    return this.stepsValue.reduce(
      (revision, step) => revision + (step.source === 'human' ? 1 : 0),
      0,
    );
  }

  result(): NpcBattleResult | null {
    const status = this.status();
    if (status.phase !== 'finished' || status.endReason === null) return null;
    return {
      winner: status.winner,
      endReason: status.endReason,
      turns: status.turn,
      finalStateHash: status.stateHash,
      finalIdentityHash: status.identityHash,
      appliedActions: status.appliedActions,
    };
  }

  private assertRuntime(): void {
    try {
      validateVersionValues(this.headerValue);
    } catch {
      throw new EngineBattleAdapterError('BATTLE_RUNTIME_INVALID');
    }
    if (
      !plainObject(this.headerValue) ||
      !exactKeys(this.headerValue, HEADER_KEYS, HEADER_KEYS) ||
      !validSeed(this.headerValue.seed) ||
      !validDeckPair(this.headerValue.decks) ||
      this.headerValue.firstPlayerFromSeed !== true ||
      this.stateValue.firstPlayer !== this.headerValue.firstPlayer ||
      !Array.isArray(this.initialEventsValue) ||
      !Array.isArray(this.stepsValue) ||
      battleCardIdentityHash(this.initialBattleCardsValue) !== this.initialIdentityHashValue
    ) {
      throw new EngineBattleAdapterError('BATTLE_RUNTIME_INVALID');
    }
    // OLG-301: mode別の追加検査。NPC戦(既定'npc')の検査条件は従来と一切変えていない。
    if (this.modeValue === 'pvp') {
      if (
        this.headerValue.mode !== 'pvp' ||
        this.headerValue.manualFor !== null ||
        this.stateValue.manualFor !== null
      ) {
        throw new EngineBattleAdapterError('BATTLE_RUNTIME_INVALID');
      }
    } else if (
      this.headerValue.mode !== 'npc' ||
      this.headerValue.humanPlayer !== HUMAN_PLAYER ||
      this.headerValue.manualFor !== HUMAN_PLAYER ||
      this.stateValue.manualFor !== HUMAN_PLAYER
    ) {
      throw new EngineBattleAdapterError('BATTLE_RUNTIME_INVALID');
    }
    assertBattleCardLedger(
      this.stateValue,
      this.battleCardsValue,
      this.battleCardCatalogValue,
    );
  }

  private pumpNpcIntoAuthoritativeState(): void {
    const trialState = structuredClone(this.stateValue);
    const trialBattleCards = structuredClone(this.battleCardsValue);
    const trialSteps = this.stepsValue.slice();
    try {
      this.pumpNpc(trialState, trialBattleCards, trialSteps);
    } catch (error) {
      if (error instanceof EngineBattleAdapterError) throw error;
      throw new EngineBattleAdapterError('BATTLE_ENGINE_FAILURE');
    }
    this.stateValue = trialState;
    this.battleCardsValue = trialBattleCards;
    this.stepsValue = trialSteps;
  }

  private pumpNpc(
    state: BattleState,
    battleCards: BattleCardLedger,
    steps: AppliedBattleStep[],
  ): void {
    const npc = searchAi({ keepHand: 2 });
    let actions = 0;
    while (state.phase !== 'finished' && actingPlayer(state) === NPC_PLAYER) {
      actions += 1;
      if (actions > MAX_NPC_ACTIONS_PER_TRANSITION) {
        throw new EngineBattleAdapterError('BATTLE_NPC_WATCHDOG_EXCEEDED');
      }
      const selected = npc.choose(state, NPC_PLAYER);
      const engineAction = exactLegalEngineAction(state, selected);
      if (!engineAction) throw new EngineBattleAdapterError('BATTLE_ENGINE_FAILURE');
      const matchAction = matchActionFromEngineAction(
        state,
        battleCards,
        NPC_PLAYER,
        engineAction,
      );
      this.applyStep(
        state,
        battleCards,
        steps,
        NPC_PLAYER,
        'npc',
        matchAction,
        engineAction,
      );
    }
  }

  private applyStep(
    state: BattleState,
    battleCards: BattleCardLedger,
    steps: AppliedBattleStep[],
    player: PlayerIndex,
    source: AppliedBattleStep['source'],
    matchAction: MatchAction,
    engineAction: BattleAction,
  ): void {
    if (state.phase === 'finished' || actingPlayer(state) !== player) {
      throw new EngineBattleAdapterError('BATTLE_ENGINE_FAILURE');
    }
    const previousEventSequence = state.eventSeq;
    const mutations = applyActionWithCardTrace(state, engineAction);
    if (!Array.isArray(mutations)) {
      throw new EngineBattleAdapterError('BATTLE_ENGINE_FAILURE');
    }
    for (const mutation of mutations) applyBattleCardMutation(battleCards, mutation);
    assertBattleCardLedger(state, battleCards, this.battleCardCatalogValue);
    steps.push({
      sequence: steps.length,
      player,
      source,
      action: structuredClone(matchAction),
      stateHash: stateHash(state),
      identityHash: battleCardIdentityHash(battleCards),
      events: eventsSince(state, previousEventSequence),
    });
  }
}
