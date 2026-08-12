import { DurableObject } from 'cloudflare:workers';
import {
  MATCH_ID_PATTERN,
  MATCH_PLAYER_PROJECTION_VERSION,
  MATCH_VIEWER_EVENT_VERSION,
  MAX_MATCH_VIEWER_DELTA_BATCHES,
  MAX_MATCH_REVISION,
  parseMatchAction,
  parseMatchCommandCandidate,
  parseMatchCommandId,
  parseMatchCommandResult,
  parseMatchId,
  parseMatchRevision,
  type MatchAction,
  type MatchCommandCandidate,
  type MatchCommandId,
  type MatchCommandResult,
  type MatchPlayerProjection,
  type MatchRevision,
  type MatchServerFrame,
  type MatchTerminalProjection,
  type MatchViewerEventBatch,
  type MatchViewerSeat,
  type MatchViewerSync,
} from '@bravers/protocol';
import { createSessionRuntimeConfig } from '../auth/sessionRuntimeConfig';
import type { TokenDigestCandidate } from '../auth/sessionCrypto';
import { applyPvpMatchResultToRating } from '../rating/applyMatchRating';
import { SupabaseRatingStore, type RatingStore } from '../rating/ratingStore';
import {
  EngineBattleAdapter,
  EngineBattleAdapterError,
  ENGINE_BATTLE_ADAPTER_VERSION,
  G1_NPC_POLICY_ID,
  HUMAN_PLAYER,
  NPC_PLAYER,
  canonicalBattlePersistenceJson,
  createPlayerBattleProjection,
  createSpectatorBattleProjection,
  currentEngineBattleVersions,
  g1NpcBattleInput,
  parseFormatVersionId,
  type AppliedBattleStep,
  type AuthoritativeBattleCheckpoint,
  type AuthoritativeBattleSnapshot,
  type CreatePvpBattleInput,
  type DeckList,
  type EngineBattleVersions,
  type NpcBattleResult,
  type NpcBattleStatus,
} from '../battle/engineBattleAdapter';
import {
  CLOCK_PRESETS,
  applyDisconnect,
  applyReconnect,
  createPvpClockState,
  evaluateDecision,
  resolveDecision,
  type AutoResolution,
  type ClockPresetName,
  type DecisionKind,
  type PvpClockState,
} from './pvpClock';
import {
  sessionCoordinatorStub,
  type SessionCoordinatorPort,
  type SessionMatchRegistrationResult,
  type SessionMatchReferenceInput,
} from '../session/sessionCoordinatorDurableObject';
import {
  MatchCommandLedger,
  MatchCommandLedgerError,
  MatchCommandPayloadError,
  identifyMatchCommandPayload,
  validateStoredMatchCommandPayloadIdentity,
  MAX_MATCH_COMMAND_RECORDS,
  MAX_MATCH_COMMAND_REJECTION_RECORDS,
  type MatchCommandPayloadIdentity,
} from './matchCommandLedger';
import {
  MatchWireFrameError,
  parseMatchCommandWebSocketFrame,
  serializeMatchServerFrame,
} from './matchWire';
import {
  generateSeatToken,
  parseSeatAuthFrame,
  seatTokenDigestCandidates,
  seatTokenDigestHex,
} from './seatToken';
import {
  ViewerEventProjectionError,
  createMatchViewerEventBatch,
} from './viewerEventProjection';

const MATCH_PATH = /^\/matches\/([A-Za-z0-9_-]{1,64})\/ws$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const PROBE_PREFIX = 'probe:';
const AUTHENTICATION_CLOSE_CODE = 1008;
const AUTHENTICATION_CLOSE_REASON = 'AUTH_FAILED';
const SESSION_CLOSE_REASON = 'SESSION_ENDED';
const SEAT_CLOSE_REASON = 'SEAT_REASSIGNED';
const MATCH_FRAME_TOO_LARGE_CLOSE_CODE = 1009;
const MATCH_FRAME_TOO_LARGE_CLOSE_REASON = 'MATCH_FRAME_TOO_LARGE';
const MATCH_FRAME_INVALID_CLOSE_REASON = 'MATCH_FRAME_INVALID';
const MATCH_UNAVAILABLE_CLOSE_CODE = 1011;
const MATCH_UNAVAILABLE_CLOSE_REASON = 'MATCH_UNAVAILABLE';
const MATCH_ENDED_CLOSE_CODE = 1000;
const MATCH_ENDED_CLOSE_REASON = 'MATCH_ENDED';
const REFERENCE_CLEANUP_DEADLINE_KIND = 'coordinator-cleanup';
const REFERENCE_CLEANUP_RETRY_BASE_MS = 1_000;
const REFERENCE_CLEANUP_RETRY_MAX_MS = 60_000;
const REFERENCE_CLEANUP_BATCH_SIZE = 1;
const TERMINAL_RELEASE_DEADLINE_KIND = 'coordinator-terminal-release';
const TERMINAL_RELEASE_PHASE_UNREGISTER = 'unregister_pending';
const TERMINAL_RELEASE_PHASE_RESERVATION = 'reservation_release_pending';
/**
 * OLG-303: PvP専用のチェスクロック/意思決定タイマー(pvpClock.ts)用deadline。DO当たり
 * 最大1試合(=最大1件の未決着意思決定)なので、do_deadline.deadline_keyは固定文字列でよい。
 */
const PVP_CLOCK_DEADLINE_KIND = 'pvp-clock';
const PVP_CLOCK_DEADLINE_KEY = 'pvp-clock';
/** OLG-303: ルームの「ゆっくり」preset選択UIは未実装(Step G待ち)。それまでは全PvPを標準固定とする。 */
const DEFAULT_PVP_CLOCK_PRESET: ClockPresetName = 'standard';
export const NPC_MATCH_ID_PATTERN = /^npc-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BATTLE_PERSISTENCE_VERSION = 1;
// v1 hydrateは改変検知のため全stable stepを再演する。周期checkpoint版までのDO CPU/RAM防御上限。
const MAX_PERSISTED_BATTLE_STEPS = 4_096;
const MAX_PERSISTED_BATTLE_EVENTS = 32_768;
const MAX_PERSISTED_BATTLE_HISTORY_BYTES = 16 * 1024 * 1024;
const MAX_PERSISTED_HEADER_BYTES = 128 * 1024;
const MAX_PERSISTED_INITIAL_CARDS_BYTES = 512 * 1024;
const MAX_PERSISTED_STATE_BYTES = 1024 * 1024;
const MAX_PERSISTED_BATTLE_CARDS_BYTES = 512 * 1024;
const MAX_PERSISTED_STEP_BYTES = 32 * 1024;
const MAX_PERSISTED_EVENT_BYTES = 8 * 1024;
const MAX_PERSISTED_RECEIPT_BYTES = 2 * 1024;
export const MAX_MATCH_RESUME_EVENT_BATCHES = MAX_MATCH_VIEWER_DELTA_BATCHES;
const STATE_HASH_PATTERN = /^[0-9a-f]{16}$/;
const IDENTITY_HASH_PATTERN = /^i1-[0-9a-f]{16}$/;

export const SEAT_TOKEN_TTL_MS = 30_000;
export const SEAT_AUTH_FRAME_TIMEOUT_MS = 5_000;
export const MAX_OUTSTANDING_SEAT_TOKENS = 4;

export const INTERNAL_ACCOUNT_ID_HEADER = 'X-Bravers-Internal-Account-Id';
export const INTERNAL_SESSION_ID_HEADER = 'X-Bravers-Internal-Session-Id';
export const INTERNAL_SESSION_VERSION_HEADER = 'X-Bravers-Internal-Session-Version';

export type MatchSeatId = 'player-1' | 'player-2';

export interface MatchSessionPrincipal {
  accountId: string;
  sessionId: string;
  sessionVersion: number;
}

export type NpcBattleLifecycleState =
  | 'provisioning'
  | 'active'
  | 'finished'
  | 'cancelled'
  | 'abandoned';

export type NpcBattleCancellationReason = 'server_cancelled' | 'start_failed';
/**
 * OLG-303: 'timeout'は設計11.5のTIMEOUT敗北(チェスクロック使い切り／大きな時間切れの
 * 連続2回・合計3回)。'abandoned'と同じ終端パターン(離脱していない側=winner)を再利用する
 * ため、reasonの値だけ増やす。OLG-404のレート反映は'abandoned'をkindだけで判定しており
 * reasonの値を問わないため、この追加だけで自動的にレート対象になる。
 */
export type NpcBattleAbandonReason = 'player_abandoned' | 'timeout';

export type NpcBattleTerminalResult =
  | {
      kind: 'finished';
      winner: 0 | 1 | null;
      endReason: NpcBattleResult['endReason'];
      turns: number;
      finalStateHash: string;
      appliedActions: number;
    }
  | {
      kind: 'cancelled';
      winner: null;
      reason: NpcBattleCancellationReason;
      turns: number | null;
      finalStateHash: string | null;
      appliedActions: number | null;
    }
  | {
      kind: 'abandoned';
      /**
       * OLG-301: NPC戦(match_kind==='npc')は従来通り常にNPC_PLAYER固定。
       * PvP(match_kind==='pvp')は離脱していない側のseatのengine PlayerIndex
       * （HUMAN_PLAYER=player-1 or NPC_PLAYER=player-2の数値を転用）になる。
       */
      winner: 0 | 1;
      reason: NpcBattleAbandonReason;
      turns: number;
      finalStateHash: string;
      appliedActions: number;
    };

export interface NpcBattleLifecycle {
  matchId: string;
  state: NpcBattleLifecycleState;
  principal: MatchSessionPrincipal;
  seatId: MatchSeatId;
  assignmentVersion: number | null;
  seed: number;
  versions: EngineBattleVersions;
  startedAtEpochMs: number;
  terminalAtEpochMs: number | null;
  terminalResult: NpcBattleTerminalResult | null;
}

export interface StartNpcBattleInput {
  principal: MatchSessionPrincipal;
  seed: number;
}

export type StartNpcBattleResult =
  | { state: 'ready'; created: boolean }
  | { state: 'conflict' }
  | { state: 'unavailable' };

/**
 * OLG-301: PvP戦の起動入力。呼び出し元はRoomCoordinatorDO/QueueDO想定(両者Ready後に
 * matchId/seedを予約して呼ぶ)。NPC戦と異なりserver内蔵fixtureではなく、両者のdeckを
 * 明示的に受け取る。decks[0]がplayer-1、decks[1]がplayer-2のデッキに対応する
 * (EngineBattleAdapter.createPvpと同じ並び)。
 *
 * OLG-404: `rated`はこの試合の結果をGlicko-2レートへ反映するかどうか。設計4.2の
 * レート戦(クイック対戦)はtrue、4.3のルームマッチはfalse(「レートは付けない」)。
 * 呼び出し元が明示的に決める(既定値は持たない。fail closedで無指定を弾く)。
 */
export interface StartPvpBattleInput {
  player1: MatchSessionPrincipal;
  player2: MatchSessionPrincipal;
  seed: number;
  decks: [DeckList, DeckList];
  rated: boolean;
}

export type StartPvpBattleResult = StartNpcBattleResult;

export interface ApplyNpcBattleCommandInput {
  principal: MatchSessionPrincipal;
  command: unknown;
}

export type NpcBattleRecoveryStatus = {
  state: 'provisioning' | 'active' | 'terminal';
  matchId: string;
};

export interface GetNpcBattleReceiptInput {
  principal: MatchSessionPrincipal;
  commandId: unknown;
}

type AcceptedMatchCommandResult = Extract<MatchCommandResult, { state: 'accepted' }>;
type RejectedMatchCommandResult = Extract<MatchCommandResult, { state: 'rejected' }>;
type RevisionMismatchCommandResult = Extract<
  RejectedMatchCommandResult,
  { errorCode: 'MATCH_REVISION_MISMATCH' }
>;
type ActionOrTerminalCommandResult = Extract<
  RejectedMatchCommandResult,
  { errorCode: 'MATCH_ACTION_INVALID' | 'MATCH_ALREADY_TERMINAL' }
>;
type CommandIdConflictResult = Extract<
  RejectedMatchCommandResult,
  { errorCode: 'MATCH_COMMAND_ID_CONFLICT' }
>;
type StoredMatchCommandResult =
  | AcceptedMatchCommandResult
  | RevisionMismatchCommandResult
  | ActionOrTerminalCommandResult;

/** browserへ返してよいACKだけ。authoritative transitionはOLG-124 projection経由に限定する。 */
export type ApplyNpcBattleCommandResult = MatchCommandResult;

export type MatchBattleErrorCode =
  | 'MATCH_BATTLE_INPUT_INVALID'
  | 'MATCH_BATTLE_NOT_STARTED'
  | 'MATCH_BATTLE_ACCESS_DENIED'
  | 'MATCH_BATTLE_ALREADY_TERMINAL'
  | 'MATCH_BATTLE_PERSISTENCE_INVALID'
  | 'MATCH_BATTLE_STATE_INVALID'
  | 'MATCH_COMMAND_CAPACITY_EXCEEDED'
  | 'MATCH_STATE_UNAVAILABLE';

export class MatchBattleError extends Error {
  constructor(public readonly code: MatchBattleErrorCode) {
    super(code);
    this.name = 'MatchBattleError';
  }
}

export type SeatAssignmentResult =
  | { state: 'assigned'; seatId: MatchSeatId; assignmentVersion: number }
  | { state: 'conflict' };

export type SeatTokenIssueResult =
  | {
      state: 'issued';
      seatToken: string;
      expiresAtEpochMs: number;
    }
  | { state: 'not_assigned' }
  | { state: 'rate_limited' };

export type SeatTokenConsumeResult =
  | {
      state: 'consumed';
      seatId: MatchSeatId;
      assignmentVersion: number;
    }
  | { state: 'invalid' }
  | { state: 'ambiguous' };

interface DiagnosticAttachment {
  mode: 'diagnostic';
  matchId: 'local-smoke';
}

interface PendingAttachment extends MatchSessionPrincipal {
  mode: 'pending';
  matchId: string;
  connectionId: string;
  authDeadlineEpochMs: number;
}

interface VerifyingAttachment extends MatchSessionPrincipal {
  mode: 'verifying';
  matchId: string;
  connectionId: string;
  authDeadlineEpochMs: number;
}

interface AuthenticatedAttachment extends MatchSessionPrincipal {
  mode: 'authenticated';
  matchId: string;
  connectionId: string;
  seatId: MatchSeatId;
  assignmentVersion: number;
  projectionVersion: typeof MATCH_PLAYER_PROJECTION_VERSION;
  viewerEventVersion: typeof MATCH_VIEWER_EVENT_VERSION;
  viewerEventSequence: number;
}

type ConnectionAttachment =
  | DiagnosticAttachment
  | PendingAttachment
  | VerifyingAttachment
  | AuthenticatedAttachment;

interface AssignmentRow {
  [key: string]: string | number | null;
  seat_id: string;
  account_id: string;
  session_id: string;
  session_version: number;
  assignment_version: number;
}

interface AssignmentReferenceRow extends AssignmentRow {
  coordinator_registration_id: string | null;
  coordinator_registration_epoch_ms: number | null;
}

interface TokenMatchRow {
  [key: string]: string | number;
  token_digest: string;
  digest_key_version: number;
  seat_id: string;
  assignment_version: number;
}

interface ReferenceCleanupRow {
  [key: string]: string | number;
  registration_id: string;
  registration_epoch_ms: number;
  seat_id: string;
  account_id: string;
  session_id: string;
  session_version: number;
  match_id: string;
  work_kind: string;
  retry_attempt: number;
}

interface BattleLifecycleRow {
  [key: string]: string | number | null;
  match_id: string;
  lifecycle_state: string;
  match_kind: string;
  account_id: string;
  session_id: string;
  session_version: number;
  seat_id: string;
  assignment_version: number | null;
  account_id_p2: string | null;
  session_id_p2: string | null;
  session_version_p2: number | null;
  assignment_version_p2: number | null;
  /** OLG-404: match_kind==='pvp'の行だけ意味を持つ。npcの行は常に0(レート対象外)。 */
  rated: number;
  seed: number;
  adapter_version: number;
  engine_version: string;
  content_version: string;
  format_version_id: string;
  npc_policy_id: string;
  started_at_ms: number;
  terminal_at_ms: number | null;
  terminal_reason: string | null;
  winner: number | null;
  engine_end_reason: string | null;
  turns: number | null;
  final_state_hash: string | null;
  applied_actions: number | null;
  persistence_version: number | null;
}

interface BattleManifestRow {
  [key: string]: string | number;
  match_id: string;
  schema_version: number;
  header_json: string;
  initial_battle_cards_json: string;
  initial_identity_hash: string;
  initial_event_count: number;
  created_at_ms: number;
}

interface BattleStateRow {
  [key: string]: string | number;
  match_id: string;
  revision: number;
  step_count: number;
  event_count: number;
  command_count: number;
  rejection_count: number;
  state_json: string;
  battle_cards_json: string;
  current_state_hash: string;
  current_identity_hash: string;
  updated_at_ms: number;
}

interface BattleCommandRow {
  [key: string]: string | number;
  record_sequence: number;
  command_id: string;
  match_id: string;
  seat_id: string;
  expected_revision: number;
  canonical_payload: string;
  payload_digest: string;
  result_state: string;
  result_revision: number;
  receipt_json: string;
  terminal_flag: number;
  created_at_ms: number;
}

interface BattleStepRow {
  [key: string]: string | number | null;
  step_sequence: number;
  command_id: string | null;
  command_revision: number;
  player: number;
  source: string;
  step_json: string;
  state_hash: string;
  identity_hash: string;
  event_start_sequence: number;
  event_count: number;
}

interface BattleEventRow {
  [key: string]: string | number;
  event_sequence: number;
  step_sequence: number;
  ordinal: number;
  event_json: string;
}

interface BattlePersistenceCounts {
  [key: string]: number;
  manifests: number;
  states: number;
  commands: number;
  steps: number;
  events: number;
}

interface PersistedBattleStepValue extends Omit<AppliedBattleStep, 'events'> {}

interface PreparedBattleStepInsert {
  step: AppliedBattleStep;
  commandId: MatchCommandId | null;
  commandRevision: MatchRevision;
  stepJson: string;
  eventStartSequence: number;
  eventJson: string[];
}

interface PreparedBattleRuntimePersistence {
  checkpoint: AuthoritativeBattleCheckpoint;
  stateJson: string;
  battleCardsJson: string;
  steps: PreparedBattleStepInsert[];
  nextEventCount: number;
  encodedBytes: number;
}

interface PreparedBattleTerminal {
  lifecycle: BattleLifecycleRow;
  terminal: NpcBattleTerminalResult;
  terminalAtEpochMs: number;
  assignmentVersion: number | null;
  /** OLG-301: match_kind==='pvp'のときだけ意味を持つ。npcは常にlifecycle.assignment_version_p2(null)のまま。 */
  assignmentVersionP2: number | null;
  dueAtEpochMs: number;
  releases: TerminalReleaseRow[];
}

interface TerminalReleaseRow {
  [key: string]: string | number;
  registration_id: string;
  registration_epoch_ms: number;
  seat_id: string;
  account_id: string;
  session_id: string;
  session_version: number;
  match_id: string;
  seed: number;
  release_phase: string;
  retry_attempt: number;
}

interface NpcReservationReleasePort extends SessionCoordinatorPort {
  releaseNpcMatch(input: {
    sessionId: string;
    accountId: string;
    sessionVersion: number;
    matchId: string;
    seed: number;
  }): Promise<{
    state: 'released' | 'missing' | 'references_remain' | 'conflict';
  }>;
}

interface MatchReferenceWork extends SessionMatchReferenceInput {
  seatId: MatchSeatId;
  accountId: string;
}

function json(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(JSON.stringify(body), { ...init, headers });
}

function isWebSocketUpgrade(request: Request): boolean {
  return request.headers.get('Upgrade')?.toLowerCase() === 'websocket';
}

function positiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 1;
}

function plainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

function nonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

/** OLG-303 規則2: 切断時刻列はNULL（接続中）か正の整数のどちらかだけを許す。 */
function nullablePositiveInteger(value: unknown): value is number | null {
  return value === null || positiveInteger(value);
}

function jsonBytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function encodePersistedJson(value: unknown, maxBytes: number): string {
  const encoded = canonicalBattlePersistenceJson(value);
  if (encoded.length === 0 || jsonBytes(encoded) > maxBytes) {
    throw new MatchBattleError('MATCH_COMMAND_CAPACITY_EXCEEDED');
  }
  return encoded;
}

function decodePersistedJson(encoded: unknown, maxBytes: number): unknown {
  if (
    typeof encoded !== 'string' ||
    encoded.length === 0 ||
    jsonBytes(encoded) > maxBytes
  ) {
    throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(encoded);
  } catch {
    throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
  }
  if (canonicalBattlePersistenceJson(decoded) !== encoded) {
    throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
  }
  return decoded;
}

function isStoredMatchCommandResult(
  result: MatchCommandResult,
): result is StoredMatchCommandResult {
  return !(
    result.state === 'rejected' &&
    result.errorCode === 'MATCH_COMMAND_ID_CONFLICT'
  );
}

function persistedBattleStepValue(step: AppliedBattleStep): PersistedBattleStepValue {
  return {
    sequence: step.sequence,
    player: step.player,
    source: step.source,
    action: structuredClone(step.action),
    stateHash: step.stateHash,
    identityHash: step.identityHash,
  };
}

function isPrincipal(value: MatchSessionPrincipal): boolean {
  return (
    UUID_PATTERN.test(value.accountId) &&
    UUID_PATTERN.test(value.sessionId) &&
    positiveInteger(value.sessionVersion)
  );
}

function isExactPrincipal(value: unknown): value is MatchSessionPrincipal {
  return (
    plainObject(value) &&
    hasExactKeys(value, ['accountId', 'sessionId', 'sessionVersion']) &&
    typeof value.accountId === 'string' &&
    typeof value.sessionId === 'string' &&
    isPrincipal(value as unknown as MatchSessionPrincipal)
  );
}

function validBattleSeed(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 0xffff_ffff;
}

function validateStartNpcBattleInput(value: unknown): asserts value is StartNpcBattleInput {
  if (
    !plainObject(value) ||
    !hasExactKeys(value, ['principal', 'seed']) ||
    !isExactPrincipal(value.principal) ||
    !validBattleSeed(value.seed)
  ) {
    throw new MatchBattleError('MATCH_BATTLE_INPUT_INVALID');
  }
}

/** 軽い構造検査だけをここで行い、deckの合法性判定自体はEngineBattleAdapter.createPvpへ委ねる。 */
function isDeckListCandidate(value: unknown): value is DeckList {
  return (
    plainObject(value) &&
    hasExactKeys(value, ['characterIds', 'cardIds']) &&
    Array.isArray(value.characterIds) &&
    value.characterIds.every((id) => typeof id === 'string') &&
    Array.isArray(value.cardIds) &&
    value.cardIds.every((id) => typeof id === 'string')
  );
}

function validateStartPvpBattleInput(value: unknown): asserts value is StartPvpBattleInput {
  if (
    !plainObject(value) ||
    !hasExactKeys(value, ['player1', 'player2', 'seed', 'decks', 'rated']) ||
    !isExactPrincipal(value.player1) ||
    !isExactPrincipal(value.player2) ||
    !validBattleSeed(value.seed) ||
    !Array.isArray(value.decks) ||
    value.decks.length !== 2 ||
    !isDeckListCandidate(value.decks[0]) ||
    !isDeckListCandidate(value.decks[1]) ||
    typeof value.rated !== 'boolean'
  ) {
    throw new MatchBattleError('MATCH_BATTLE_INPUT_INVALID');
  }
  // fail closed: 同一principal同士の自己対戦は許可しない（accountId/sessionIdどちらも別でなければならない）。
  if (
    value.player1.accountId === value.player2.accountId ||
    value.player1.sessionId === value.player2.sessionId
  ) {
    throw new MatchBattleError('MATCH_BATTLE_INPUT_INVALID');
  }
}

function validateApplyNpcBattleCommandInput(
  value: unknown,
): asserts value is ApplyNpcBattleCommandInput {
  if (
    !plainObject(value) ||
    !hasExactKeys(value, ['principal', 'command']) ||
    !isExactPrincipal(value.principal)
  ) {
    throw new MatchBattleError('MATCH_BATTLE_INPUT_INVALID');
  }
}

function validateGetNpcBattleReceiptInput(
  value: unknown,
): asserts value is GetNpcBattleReceiptInput {
  if (
    !plainObject(value) ||
    !hasExactKeys(value, ['principal', 'commandId']) ||
    !isExactPrincipal(value.principal) ||
    !parseMatchCommandId(value.commandId)
  ) {
    throw new MatchBattleError('MATCH_BATTLE_INPUT_INVALID');
  }
}

/**
 * OLG-301: seatIdは既定でplayer-1（NPC戦・従来呼び出し全て互換）。PvP戦のplayer-2を
 * 検査する呼び出しだけが明示的に'player-2'を渡す。player-2はmatch_kind==='pvp'の行でのみ
 * 一致しうる（NPC戦の行は常にaccount_id_p2 IS NULLなので機械的に不一致になる）。
 */
function samePrincipal(
  row: BattleLifecycleRow,
  principal: MatchSessionPrincipal,
  seatId: MatchSeatId = 'player-1',
): boolean {
  if (seatId === 'player-1') {
    return (
      row.account_id === principal.accountId &&
      row.session_id === principal.sessionId &&
      row.session_version === principal.sessionVersion
    );
  }
  return (
    row.match_kind === 'pvp' &&
    row.account_id_p2 === principal.accountId &&
    row.session_id_p2 === principal.sessionId &&
    row.session_version_p2 === principal.sessionVersion
  );
}

function isLifecycleState(value: string): value is NpcBattleLifecycleState {
  return (
    value === 'provisioning' ||
    value === 'active' ||
    value === 'finished' ||
    value === 'cancelled' ||
    value === 'abandoned'
  );
}

function isCancellationReason(value: unknown): value is NpcBattleCancellationReason {
  return value === 'server_cancelled' || value === 'start_failed';
}

function isAbandonReason(value: unknown): value is NpcBattleAbandonReason {
  return value === 'player_abandoned' || value === 'timeout';
}

function terminalReleaseDeadlineKey(registrationId: string): string {
  return `coordinator-terminal-release:${registrationId}`;
}

function isSeatId(value: unknown): value is MatchSeatId {
  return value === 'player-1' || value === 'player-2';
}

/** OLG-301: engine PlayerIndex(0|1)とMatchSeatIdの対応。既存のHUMAN_PLAYER/NPC_PLAYER定数を
 * そのまま流用する（NPC戦のplayer-2=NPC_PLAYERという名前の意味は、PvPではplayer-2という
 * 実プレイヤーのengine indexとして再利用しているだけで、NPC戦の挙動には影響しない）。 */
function enginePlayerForSeat(seatId: MatchSeatId): typeof HUMAN_PLAYER | typeof NPC_PLAYER {
  return seatId === 'player-1' ? HUMAN_PLAYER : NPC_PLAYER;
}

/** OLG-301: PvPの終局一般化（離脱していない側が勝ち）で使う対戦相手seatの解決。 */
function otherSeat(seatId: MatchSeatId): MatchSeatId {
  return seatId === 'player-1' ? 'player-2' : 'player-1';
}

/** OLG-303: enginePlayerForSeatの逆写像。pvpClockの意思決定seatをengine actingPlayerから求める。 */
function seatForEnginePlayer(player: typeof HUMAN_PLAYER | typeof NPC_PLAYER): MatchSeatId {
  return player === HUMAN_PLAYER ? 'player-1' : 'player-2';
}

/**
 * OLG-303: 意思決定フェーズ→pvpClockのDecisionKindの対応（設計11.5）。
 * 'charge'は対象外（「必須チャージが残る場合→サーバー定義の決定的な自動チャージ」は
 * このスライスでは未実装。chargeフェーズ中はpvp-clockのdeadlineを立てない）。
 */
function pvpDecisionKindForPhase(phase: NpcBattleStatus['phase']): DecisionKind | null {
  switch (phase) {
    case 'guard':
      return 'guard';
    case 'choice':
      return 'turnStartSkill';
    case 'play':
      return 'play';
    default:
      return null;
  }
}

/** OLG-303: pvpClockのAutoResolutionから、実際にprepareActorActionへ渡す合成actionへの対応。 */
function pvpAutoResolutionMatchAction(resolution: AutoResolution): MatchAction {
  switch (resolution) {
    case 'pass':
      return { type: 'pass' };
    case 'skip':
      return { type: 'skipTurnStart' };
    case 'endPlay':
      return { type: 'endPlay' };
  }
}

/**
 * OLG-303: そのdecisionの締切epoch msを求める。規則1(チェスクロック)と通常の意思決定上限
 * (guard 30秒/60秒等)の早い方。意思決定者(seat)が切断中(規則2)なら、切断猶予切れ時刻
 * （disconnectedAtEpochMs + disconnectGraceMs）もこの早い方の候補に加える。猶予切れの
 * 時点でこのdeadlineが発火すれば、evaluateDecision側がisPastDisconnectGraceを検知して
 * 即座に自動処理する（このdeadline関数自体は「いつalarmを起こすか」だけを決め、実際の
 * 判定はevaluateDecisionに一本化されている）。
 */
function pvpClockDeadlineAtMs(
  state: PvpClockState,
  seat: MatchSeatId,
  kind: DecisionKind,
  decisionStartedAtMs: number,
): number {
  const config = CLOCK_PRESETS[state.preset];
  const perDecisionLimitMs = kind === 'guard' ? config.guardMs : config.decisionMs;
  const seatState = state.seats[seat];
  const normalDeadlineMs = decisionStartedAtMs + Math.min(perDecisionLimitMs, seatState.remainingBudgetMs);
  if (seatState.disconnectedAtEpochMs === null) return normalDeadlineMs;
  const graceDeadlineMs = seatState.disconnectedAtEpochMs + config.disconnectGraceMs;
  return Math.min(normalDeadlineMs, graceDeadlineMs);
}

/**
 * OLG-303: pvp-clockの自動処理（pass/skipTurnStart/endPlay）はclient commandではないが、
 * match_battle_stepのCHECK制約はsource='human'の行へ必ずcommand_idを要求する。
 * match_battle_commandへ対応行は作らない（command ledger/command_countを一切変更しない設計）
 * ため、実在するclient commandと区別できるよう matchId+revision から決定論的に導出する
 * （同じmatchId/revisionへの再実行は常に同じIDになり、alarmの重複発火があっても発散しない）。
 */
async function pvpAutoCommandId(matchId: string, revision: number): Promise<MatchCommandId> {
  const digestBytes = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`bravers-pvp-clock-auto-v1:${matchId}:${revision}`),
  );
  const hex = [...new Uint8Array(digestBytes)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32);
  const commandId = parseMatchCommandId(`cmd_${hex}`);
  if (!commandId) throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
  return commandId;
}

interface PvpClockRow {
  [key: string]: string | number | null;
  preset: string;
  p1_remaining_budget_ms: number;
  p1_big_timeout_streak: number;
  p1_big_timeout_total: number;
  p1_disconnected_at_ms: number | null;
  p2_remaining_budget_ms: number;
  p2_big_timeout_streak: number;
  p2_big_timeout_total: number;
  p2_disconnected_at_ms: number | null;
  decision_seat: string;
  decision_kind: string;
  decision_started_at_ms: number;
}

interface PvpClockDecision {
  readonly state: PvpClockState;
  readonly decisionSeat: MatchSeatId;
  readonly decisionKind: DecisionKind;
  readonly decisionStartedAtMs: number;
}

/** OLG-303: persistAcceptedCommandResultへ渡す、この一手を適用した直後のpvp-clock更新内容。 */
type PvpClockCommandUpdate = { readonly state: PvpClockState; readonly status: NpcBattleStatus } | null;

function isClockPreset(value: unknown): value is ClockPresetName {
  return value === 'standard' || value === 'slow';
}

function isDecisionKind(value: unknown): value is DecisionKind {
  return value === 'guard' || value === 'turnStartSkill' || value === 'play';
}

/** SQLiteから読んだrowを信用せず、pvpClockの純粋な型へ検証しながら変換する（他のrow系と同じfail closed方針）。 */
function parsePvpClockRow(row: PvpClockRow): PvpClockDecision | null {
  if (
    !isClockPreset(row.preset) ||
    !isSeatId(row.decision_seat) ||
    !isDecisionKind(row.decision_kind) ||
    !nonNegativeInteger(row.p1_remaining_budget_ms) ||
    !nonNegativeInteger(row.p1_big_timeout_streak) ||
    !nonNegativeInteger(row.p1_big_timeout_total) ||
    !nullablePositiveInteger(row.p1_disconnected_at_ms) ||
    !nonNegativeInteger(row.p2_remaining_budget_ms) ||
    !nonNegativeInteger(row.p2_big_timeout_streak) ||
    !nonNegativeInteger(row.p2_big_timeout_total) ||
    !nullablePositiveInteger(row.p2_disconnected_at_ms) ||
    !positiveInteger(row.decision_started_at_ms)
  ) {
    return null;
  }
  return {
    state: {
      preset: row.preset,
      seats: {
        'player-1': {
          remainingBudgetMs: row.p1_remaining_budget_ms,
          disconnectedAtEpochMs: row.p1_disconnected_at_ms,
          bigTimeoutStreak: row.p1_big_timeout_streak,
          bigTimeoutTotal: row.p1_big_timeout_total,
        },
        'player-2': {
          remainingBudgetMs: row.p2_remaining_budget_ms,
          disconnectedAtEpochMs: row.p2_disconnected_at_ms,
          bigTimeoutStreak: row.p2_big_timeout_streak,
          bigTimeoutTotal: row.p2_big_timeout_total,
        },
      },
    },
    decisionSeat: row.decision_seat,
    decisionKind: row.decision_kind,
    decisionStartedAtMs: row.decision_started_at_ms,
  };
}

function isExactAuthenticatedAttachment(value: unknown): value is AuthenticatedAttachment {
  return (
    plainObject(value) &&
    hasExactKeys(value, [
      'mode',
      'matchId',
      'connectionId',
      'accountId',
      'sessionId',
      'sessionVersion',
      'seatId',
      'assignmentVersion',
      'projectionVersion',
      'viewerEventVersion',
      'viewerEventSequence',
    ]) &&
    value.mode === 'authenticated' &&
    typeof value.matchId === 'string' &&
    MATCH_ID_PATTERN.test(value.matchId) &&
    typeof value.connectionId === 'string' &&
    UUID_PATTERN.test(value.connectionId) &&
    typeof value.accountId === 'string' &&
    typeof value.sessionId === 'string' &&
    isPrincipal(value as unknown as MatchSessionPrincipal) &&
    isSeatId(value.seatId) &&
    positiveInteger(value.assignmentVersion) &&
    value.projectionVersion === MATCH_PLAYER_PROJECTION_VERSION &&
    value.viewerEventVersion === MATCH_VIEWER_EVENT_VERSION &&
    nonNegativeInteger(value.viewerEventSequence)
  );
}

function isDurableObjectResetError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'durableObjectReset' in error &&
    (error as { durableObjectReset?: unknown }).durableObjectReset === true
  );
}

function internalPrincipal(request: Request): MatchSessionPrincipal | null {
  const accountId = request.headers.get(INTERNAL_ACCOUNT_ID_HEADER);
  const sessionId = request.headers.get(INTERNAL_SESSION_ID_HEADER);
  const rawVersion = request.headers.get(INTERNAL_SESSION_VERSION_HEADER);
  if (
    !accountId ||
    !sessionId ||
    !rawVersion ||
    !/^[1-9][0-9]{0,15}$/.test(rawVersion)
  ) {
    return null;
  }
  const principal = {
    accountId,
    sessionId,
    sessionVersion: Number(rawVersion),
  };
  return isPrincipal(principal) ? principal : null;
}

function isDigestCandidate(value: TokenDigestCandidate): boolean {
  return (
    DIGEST_PATTERN.test(value.digestHex) &&
    Number.isSafeInteger(value.keyVersion) &&
    value.keyVersion >= 1 &&
    value.keyVersion <= 32_767
  );
}

function validateCandidates(
  candidates: readonly TokenDigestCandidate[],
): readonly TokenDigestCandidate[] {
  if (candidates.length < 1 || candidates.length > 8) {
    throw new TypeError('SEAT_TOKEN_CANDIDATES_INVALID');
  }
  const identities = new Set<string>();
  for (const candidate of candidates) {
    if (!isDigestCandidate(candidate)) throw new TypeError('SEAT_TOKEN_CANDIDATES_INVALID');
    const identity = `${candidate.keyVersion}:${candidate.digestHex}`;
    if (identities.has(identity)) throw new TypeError('SEAT_TOKEN_CANDIDATES_INVALID');
    identities.add(identity);
  }
  return candidates;
}

function pendingDeadlineKey(connectionId: string): string {
  return `ws-auth:${connectionId}`;
}

function referenceCleanupDeadlineKey(registrationId: string): string {
  return `coordinator-cleanup:${registrationId}`;
}

function referenceCleanupRetryDelayMs(attempt: number): number {
  const exponent = Math.max(0, Math.min(16, attempt - 1));
  return Math.min(
    REFERENCE_CLEANUP_RETRY_MAX_MS,
    REFERENCE_CLEANUP_RETRY_BASE_MS * 2 ** exponent,
  );
}

export function matchIdFromPath(pathname: string): string | null {
  return pathname.match(MATCH_PATH)?.[1] ?? null;
}

/**
 * MatchDOはmatchごとのassignment/token/connection正本。
 * browser公開NPC経路はserver予約由来だけにし、Workerの参加台帳とlocal assignmentの
 * 二重barrierを通らないsessionにはtokenを発行しない。
 */
export class MatchDO extends DurableObject<Env> {
  private operationTail: Promise<void> = Promise.resolve();
  private battleRuntime: EngineBattleAdapter | null = null;
  private battleProjectionCheckpoint: AuthoritativeBattleCheckpoint | null = null;
  private battleRevision: MatchRevision | null = null;
  /** viewer cursorはraw event数ではなく、このstable step列の1-based batch連番。 */
  private battleSteps: AppliedBattleStep[] = [];
  private readonly battleCommands = new MatchCommandLedger<StoredMatchCommandResult>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS match_seat_assignment (
          seat_id TEXT PRIMARY KEY,
          account_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          session_version INTEGER NOT NULL,
          assignment_version INTEGER NOT NULL,
          coordinator_registration_id TEXT NOT NULL,
          coordinator_registration_epoch_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          CHECK (seat_id IN ('player-1', 'player-2')),
          CHECK (session_version >= 1),
          CHECK (assignment_version >= 1),
          CHECK (coordinator_registration_epoch_ms >= 1)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS match_seat_assignment_account
          ON match_seat_assignment(account_id);
        CREATE UNIQUE INDEX IF NOT EXISTS match_seat_assignment_session
          ON match_seat_assignment(session_id);
        CREATE TABLE IF NOT EXISTS match_seat_token (
          token_digest TEXT NOT NULL,
          digest_key_version INTEGER NOT NULL,
          seat_id TEXT NOT NULL,
          account_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          session_version INTEGER NOT NULL,
          assignment_version INTEGER NOT NULL,
          issued_at_ms INTEGER NOT NULL,
          expires_at_ms INTEGER NOT NULL,
          consumed_at_ms INTEGER,
          PRIMARY KEY (token_digest, digest_key_version),
          CHECK (seat_id IN ('player-1', 'player-2')),
          CHECK (digest_key_version BETWEEN 1 AND 32767),
          CHECK (expires_at_ms > issued_at_ms)
        );
        CREATE INDEX IF NOT EXISTS match_seat_token_assignment
          ON match_seat_token(seat_id, assignment_version, expires_at_ms);
        CREATE TABLE IF NOT EXISTS match_session_invalidation (
          session_id TEXT PRIMARY KEY,
          invalidated_version INTEGER NOT NULL,
          invalidated_at_ms INTEGER NOT NULL,
          CHECK (invalidated_version >= 1)
        );
        CREATE TABLE IF NOT EXISTS do_deadline (
          deadline_key TEXT PRIMARY KEY,
          deadline_kind TEXT NOT NULL,
          due_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS do_deadline_due ON do_deadline(due_at_ms);
        CREATE TABLE IF NOT EXISTS pvp_clock (
          clock_key INTEGER PRIMARY KEY CHECK (clock_key = 1),
          preset TEXT NOT NULL,
          p1_remaining_budget_ms INTEGER NOT NULL,
          p1_big_timeout_streak INTEGER NOT NULL DEFAULT 0,
          p1_big_timeout_total INTEGER NOT NULL DEFAULT 0,
          p1_disconnected_at_ms INTEGER,
          p2_remaining_budget_ms INTEGER NOT NULL,
          p2_big_timeout_streak INTEGER NOT NULL DEFAULT 0,
          p2_big_timeout_total INTEGER NOT NULL DEFAULT 0,
          p2_disconnected_at_ms INTEGER,
          decision_seat TEXT NOT NULL,
          decision_kind TEXT NOT NULL,
          decision_started_at_ms INTEGER NOT NULL,
          CHECK (preset IN ('standard', 'slow')),
          CHECK (decision_seat IN ('player-1', 'player-2')),
          CHECK (decision_kind IN ('guard', 'turnStartSkill', 'play')),
          CHECK (p1_remaining_budget_ms >= 0),
          CHECK (p2_remaining_budget_ms >= 0),
          CHECK (p1_big_timeout_streak >= 0),
          CHECK (p2_big_timeout_streak >= 0),
          CHECK (p1_big_timeout_total >= 0),
          CHECK (p2_big_timeout_total >= 0),
          CHECK (decision_started_at_ms >= 1),
          CHECK (p1_disconnected_at_ms IS NULL OR p1_disconnected_at_ms >= 1),
          CHECK (p2_disconnected_at_ms IS NULL OR p2_disconnected_at_ms >= 1)
        );
        CREATE TABLE IF NOT EXISTS match_reference_cleanup (
          registration_id TEXT PRIMARY KEY,
          registration_epoch_ms INTEGER NOT NULL,
          seat_id TEXT NOT NULL UNIQUE,
          account_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          session_version INTEGER NOT NULL,
          match_id TEXT NOT NULL,
          work_kind TEXT NOT NULL,
          retry_attempt INTEGER NOT NULL DEFAULT 0,
          CHECK (seat_id IN ('player-1', 'player-2')),
          CHECK (work_kind IN ('pending_assignment', 'cleanup')),
          CHECK (registration_epoch_ms >= 1),
          CHECK (session_version >= 1),
          CHECK (retry_attempt >= 0)
        );
        CREATE TABLE IF NOT EXISTS match_reference_clock (
          clock_key INTEGER PRIMARY KEY CHECK (clock_key = 1),
          last_epoch_ms INTEGER NOT NULL CHECK (last_epoch_ms >= 1)
        );
        CREATE TABLE IF NOT EXISTS match_battle_lifecycle (
          lifecycle_key INTEGER PRIMARY KEY CHECK (lifecycle_key = 1),
          match_id TEXT NOT NULL UNIQUE,
          lifecycle_state TEXT NOT NULL,
          match_kind TEXT NOT NULL DEFAULT 'npc',
          account_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          session_version INTEGER NOT NULL,
          seat_id TEXT NOT NULL,
          assignment_version INTEGER,
          account_id_p2 TEXT,
          session_id_p2 TEXT,
          session_version_p2 INTEGER,
          assignment_version_p2 INTEGER,
          rated INTEGER NOT NULL DEFAULT 0,
          seed INTEGER NOT NULL,
          adapter_version INTEGER NOT NULL,
          engine_version TEXT NOT NULL,
          content_version TEXT NOT NULL,
          format_version_id TEXT NOT NULL,
          npc_policy_id TEXT NOT NULL,
          started_at_ms INTEGER NOT NULL,
          terminal_at_ms INTEGER,
          terminal_reason TEXT,
          winner INTEGER,
          engine_end_reason TEXT,
          turns INTEGER,
          final_state_hash TEXT,
          applied_actions INTEGER,
          persistence_version INTEGER,
          CHECK (lifecycle_state IN (
            'provisioning', 'active', 'finished', 'cancelled', 'abandoned'
          )),
          CHECK (match_kind IN ('npc', 'pvp')),
          CHECK (seat_id = 'player-1'),
          CHECK (session_version >= 1),
          CHECK (assignment_version IS NULL OR assignment_version >= 1),
          CHECK (
            match_kind = 'npc'
            OR (account_id_p2 IS NOT NULL AND session_id_p2 IS NOT NULL AND session_version_p2 IS NOT NULL)
          ),
          CHECK (session_version_p2 IS NULL OR session_version_p2 >= 1),
          CHECK (assignment_version_p2 IS NULL OR assignment_version_p2 >= 1),
          CHECK (rated IN (0, 1)),
          CHECK (match_kind = 'pvp' OR rated = 0),
          CHECK (seed BETWEEN 0 AND 4294967295),
          CHECK (adapter_version >= 1),
          CHECK (started_at_ms >= 1),
          CHECK (terminal_at_ms IS NULL OR terminal_at_ms >= started_at_ms),
          CHECK (winner IS NULL OR winner IN (0, 1)),
          CHECK (turns IS NULL OR turns >= 0),
          CHECK (applied_actions IS NULL OR applied_actions >= 0),
          CHECK (persistence_version IS NULL OR persistence_version = 1)
        );
        CREATE TABLE IF NOT EXISTS match_battle_manifest (
          manifest_key INTEGER PRIMARY KEY CHECK (manifest_key = 1),
          match_id TEXT NOT NULL UNIQUE,
          schema_version INTEGER NOT NULL CHECK (schema_version = 1),
          header_json TEXT NOT NULL,
          initial_battle_cards_json TEXT NOT NULL,
          initial_identity_hash TEXT NOT NULL,
          initial_event_count INTEGER NOT NULL,
          created_at_ms INTEGER NOT NULL,
          CHECK (length(CAST(header_json AS BLOB)) BETWEEN 1 AND 131072),
          CHECK (length(CAST(initial_battle_cards_json AS BLOB)) BETWEEN 1 AND 524288),
          CHECK (length(initial_identity_hash) = 19),
          CHECK (initial_event_count BETWEEN 0 AND ${MAX_PERSISTED_BATTLE_EVENTS}),
          CHECK (created_at_ms >= 1)
        );
        CREATE TABLE IF NOT EXISTS match_battle_state (
          state_key INTEGER PRIMARY KEY CHECK (state_key = 1),
          match_id TEXT NOT NULL UNIQUE,
          revision INTEGER NOT NULL,
          step_count INTEGER NOT NULL,
          event_count INTEGER NOT NULL,
          command_count INTEGER NOT NULL,
          rejection_count INTEGER NOT NULL,
          state_json TEXT NOT NULL,
          battle_cards_json TEXT NOT NULL,
          current_state_hash TEXT NOT NULL,
          current_identity_hash TEXT NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          CHECK (revision BETWEEN 0 AND 9007199254740990),
          CHECK (step_count BETWEEN 0 AND ${MAX_PERSISTED_BATTLE_STEPS}),
          CHECK (event_count BETWEEN 0 AND ${MAX_PERSISTED_BATTLE_EVENTS}),
          CHECK (command_count BETWEEN 0 AND 2048),
          CHECK (rejection_count BETWEEN 0 AND 512),
          CHECK (rejection_count <= command_count),
          CHECK (length(CAST(state_json AS BLOB)) BETWEEN 1 AND 1048576),
          CHECK (length(CAST(battle_cards_json AS BLOB)) BETWEEN 1 AND 524288),
          CHECK (length(current_state_hash) = 16),
          CHECK (length(current_identity_hash) = 19),
          CHECK (updated_at_ms >= 1)
        );
        CREATE TABLE IF NOT EXISTS match_battle_command (
          record_sequence INTEGER PRIMARY KEY CHECK (record_sequence >= 0),
          command_id TEXT NOT NULL UNIQUE,
          match_id TEXT NOT NULL,
          seat_id TEXT NOT NULL CHECK (seat_id IN ('player-1', 'player-2')),
          expected_revision INTEGER NOT NULL,
          canonical_payload TEXT NOT NULL,
          payload_digest TEXT NOT NULL,
          result_state TEXT NOT NULL CHECK (result_state IN ('accepted', 'rejected')),
          result_revision INTEGER NOT NULL,
          receipt_json TEXT NOT NULL,
          terminal_flag INTEGER NOT NULL DEFAULT 0 CHECK (terminal_flag IN (0, 1)),
          created_at_ms INTEGER NOT NULL,
          CHECK (expected_revision BETWEEN 0 AND 9007199254740990),
          CHECK (result_revision BETWEEN 0 AND 9007199254740990),
          CHECK (length(CAST(canonical_payload AS BLOB)) BETWEEN 1 AND 4096),
          CHECK (length(payload_digest) = 64),
          CHECK (length(CAST(receipt_json AS BLOB)) BETWEEN 1 AND 2048),
          CHECK (created_at_ms >= 1)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS match_battle_command_accepted_revision
          ON match_battle_command(result_revision) WHERE result_state = 'accepted';
        CREATE UNIQUE INDEX IF NOT EXISTS match_battle_command_terminal
          ON match_battle_command(terminal_flag) WHERE terminal_flag = 1;
        CREATE TABLE IF NOT EXISTS match_battle_step (
          step_sequence INTEGER PRIMARY KEY CHECK (step_sequence >= 0),
          command_id TEXT,
          command_revision INTEGER NOT NULL,
          player INTEGER NOT NULL CHECK (player IN (0, 1)),
          source TEXT NOT NULL CHECK (source IN ('human', 'npc')),
          step_json TEXT NOT NULL,
          state_hash TEXT NOT NULL,
          identity_hash TEXT NOT NULL,
          event_start_sequence INTEGER NOT NULL,
          event_count INTEGER NOT NULL,
          CHECK (command_revision BETWEEN 0 AND 9007199254740990),
          -- OLG-301: NPC戦はhuman=player0/npc=player1のまま(無改修)。PvPは両者とも
          -- source='human'（player-1=0, player-2=1のどちらも取りうる）で書き込む。
          CHECK (source = 'human' OR (source = 'npc' AND player = 1)),
          CHECK (command_id IS NOT NULL OR (source = 'npc' AND command_revision = 0)),
          CHECK (length(CAST(step_json AS BLOB)) BETWEEN 1 AND 32768),
          CHECK (length(state_hash) = 16),
          CHECK (length(identity_hash) = 19),
          CHECK (event_start_sequence BETWEEN 0 AND ${MAX_PERSISTED_BATTLE_EVENTS}),
          CHECK (event_count BETWEEN 0 AND ${MAX_PERSISTED_BATTLE_EVENTS})
        );
        CREATE INDEX IF NOT EXISTS match_battle_step_command
          ON match_battle_step(command_id, step_sequence);
        CREATE TABLE IF NOT EXISTS match_battle_event (
          event_sequence INTEGER PRIMARY KEY CHECK (event_sequence >= 0),
          step_sequence INTEGER NOT NULL CHECK (step_sequence >= -1),
          ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
          event_json TEXT NOT NULL,
          UNIQUE (step_sequence, ordinal),
          CHECK (length(CAST(event_json AS BLOB)) BETWEEN 1 AND 8192)
        );
        CREATE TABLE IF NOT EXISTS match_terminal_release (
          seat_id TEXT PRIMARY KEY,
          registration_id TEXT NOT NULL UNIQUE,
          registration_epoch_ms INTEGER NOT NULL,
          account_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          session_version INTEGER NOT NULL,
          match_id TEXT NOT NULL,
          seed INTEGER NOT NULL,
          release_phase TEXT NOT NULL,
          retry_attempt INTEGER NOT NULL DEFAULT 0,
          CHECK (seat_id IN ('player-1', 'player-2')),
          CHECK (registration_epoch_ms >= 1),
          CHECK (session_version >= 1),
          CHECK (seed BETWEEN 0 AND 4294967295),
          CHECK (release_phase IN (
            'unregister_pending', 'reservation_release_pending'
          )),
          CHECK (retry_attempt >= 0)
        );
      `);
      const assignmentColumns = this.ctx.storage.sql.exec<{ name: string }>(
        `PRAGMA table_info(match_seat_assignment)`,
      ).toArray();
      if (!assignmentColumns.some((column) => column.name === 'coordinator_registration_id')) {
        this.ctx.storage.sql.exec(
          `ALTER TABLE match_seat_assignment
             ADD COLUMN coordinator_registration_id TEXT`,
        );
      }
      if (!assignmentColumns.some((column) => column.name === 'coordinator_registration_epoch_ms')) {
        this.ctx.storage.sql.exec(
          `ALTER TABLE match_seat_assignment
             ADD COLUMN coordinator_registration_epoch_ms INTEGER`,
        );
        this.ctx.storage.sql.exec(
          `UPDATE match_seat_assignment
              SET coordinator_registration_epoch_ms = updated_at_ms
            WHERE coordinator_registration_id IS NOT NULL
          AND coordinator_registration_epoch_ms IS NULL`,
        );
      }
      const lifecycleColumns = this.ctx.storage.sql.exec<{ name: string }>(
        `PRAGMA table_info(match_battle_lifecycle)`,
      ).toArray();
      if (!lifecycleColumns.some((column) => column.name === 'persistence_version')) {
        this.ctx.storage.sql.exec(
          `ALTER TABLE match_battle_lifecycle ADD COLUMN persistence_version INTEGER`,
        );
      }
      // OLG-301: G3 PvP core化。既存(NPC専用)のDOにplayer-2用の列を追加する。
      // match_kindはDEFAULT 'npc'なので、既存行・既存INSERT文（列を明示しない）は無改修のまま
      // 'npc'として扱われ続ける（互換性維持）。
      if (!lifecycleColumns.some((column) => column.name === 'match_kind')) {
        this.ctx.storage.sql.exec(
          `ALTER TABLE match_battle_lifecycle ADD COLUMN match_kind TEXT NOT NULL DEFAULT 'npc'`,
        );
      }
      if (!lifecycleColumns.some((column) => column.name === 'account_id_p2')) {
        this.ctx.storage.sql.exec(
          `ALTER TABLE match_battle_lifecycle ADD COLUMN account_id_p2 TEXT`,
        );
      }
      if (!lifecycleColumns.some((column) => column.name === 'session_id_p2')) {
        this.ctx.storage.sql.exec(
          `ALTER TABLE match_battle_lifecycle ADD COLUMN session_id_p2 TEXT`,
        );
      }
      if (!lifecycleColumns.some((column) => column.name === 'session_version_p2')) {
        this.ctx.storage.sql.exec(
          `ALTER TABLE match_battle_lifecycle ADD COLUMN session_version_p2 INTEGER`,
        );
      }
      if (!lifecycleColumns.some((column) => column.name === 'assignment_version_p2')) {
        this.ctx.storage.sql.exec(
          `ALTER TABLE match_battle_lifecycle ADD COLUMN assignment_version_p2 INTEGER`,
        );
      }
      // OLG-404: 既存行(このALTER以前に作られたDO)は全てratedを指定していないため、
      // レート対象外(0)として扱う(既存の未レート試合を後追いでレート化しない)。
      if (!lifecycleColumns.some((column) => column.name === 'rated')) {
        this.ctx.storage.sql.exec(
          `ALTER TABLE match_battle_lifecycle ADD COLUMN rated INTEGER NOT NULL DEFAULT 0`,
        );
      }
      await this.hydrateBattlePersistence();
    });
  }

  async sqliteReady(): Promise<boolean> {
    return this.ctx.storage.sql.exec<{ ok: number }>('SELECT 1 AS ok').one().ok === 1;
  }

  /** Worker内部だけが呼ぶ。match ID・seed・deck/versionはbrowser入力にしない。 */
  async startNpcBattle(input: StartNpcBattleInput): Promise<StartNpcBattleResult> {
    validateStartNpcBattleInput(input);
    if (!this.ctx.id.name || !NPC_MATCH_ID_PATTERN.test(this.ctx.id.name)) {
      throw new MatchBattleError('MATCH_BATTLE_INPUT_INVALID');
    }
    return this.withOperationLock(() => this.startNpcBattleExclusive(input));
  }

  /**
   * OLG-301: Worker内部専用（RoomCoordinatorDO想定）。matchIdは"npc-"接頭辞を持たない
   * 汎用MATCH_ID_PATTERNのIDでなければならない（NPC戦との取り違えをfail closedで防ぐ）。
   */
  async startPvpBattle(input: StartPvpBattleInput): Promise<StartPvpBattleResult> {
    validateStartPvpBattleInput(input);
    const matchId = this.ctx.id.name;
    if (!matchId || !MATCH_ID_PATTERN.test(matchId) || NPC_MATCH_ID_PATTERN.test(matchId)) {
      throw new MatchBattleError('MATCH_BATTLE_INPUT_INVALID');
    }
    return this.withOperationLock(() => this.startPvpBattleExclusive(input));
  }

  /** OLG-122 commandを内部RPCで扱う。browser wireはOLG-124まで開かない。 */
  async applyNpcBattleCommand(
    input: ApplyNpcBattleCommandInput,
  ): Promise<ApplyNpcBattleCommandResult> {
    validateApplyNpcBattleCommandInput(input);
    return this.withOperationLock(() => this.applyNpcBattleCommandExclusive(input));
  }

  /** callerがoperation lockを保持した状態でcommand commitとprojection生成を直列化する。 */
  private async applyNpcBattleCommandExclusive(
    input: ApplyNpcBattleCommandInput,
  ): Promise<ApplyNpcBattleCommandResult> {
    // OLG-301: principalがplayer-1/player-2のどちらのseatかを解決する。NPC戦
    // （match_kind!=='pvp'の行）は常にplayer-1へ収束するため既存挙動は変わらない。
    const actingSeat = this.resolveActingSeat(input.principal);
    let lifecycle = this.requireBattleLifecycle(input.principal, true, actingSeat);
    const command = parseMatchCommandCandidate(input.command);
    if (!command) throw new MatchBattleError('MATCH_BATTLE_INPUT_INVALID');
    const matchId = this.ctx.id.name;
    if (!matchId || command.matchId !== matchId) {
      throw new MatchBattleError('MATCH_BATTLE_INPUT_INVALID');
    }
    const revision = this.requireBattleRevision();
    let identity: MatchCommandPayloadIdentity;
    try {
      identity = await identifyMatchCommandPayload(command, actingSeat);
    } catch (error) {
      if (error instanceof MatchCommandPayloadError) {
        throw new MatchBattleError('MATCH_BATTLE_INPUT_INVALID');
      }
      throw error;
    }

    // active runtimeとcommand revisionのdriftをcached ACKでも隠さない。terminal lifecycleは
    // 保存済みledger replayだけruntime無しを許す。
    let runtime: EngineBattleAdapter | null = null;
    if (lifecycle.lifecycle_state === 'active') {
      runtime = this.requireBattleRuntime();
      if (runtime.commandRevision() !== revision) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      const finished = runtime.result();
      if (finished) {
        lifecycle = await this.persistBattleTerminal(
          lifecycle,
          this.finishedTerminalResult(finished),
        );
        runtime = null;
      }
    }

    const known = this.battleCommands.lookup(command.commandId, identity);
    if (known.state === 'replay') {
      return known.result;
    }
    if (known.state === 'conflict') {
      return this.commandIdConflictResult(command, known.originalRevision);
    }
    if (!this.battleCommands.hasCapacity()) {
      throw new MatchBattleError('MATCH_COMMAND_CAPACITY_EXCEEDED');
    }

    if (command.expectedRevision !== revision) {
      return this.persistRejectedCommandResult(
        actingSeat,
        command,
        identity,
        this.revisionMismatchCommandResult(
          command,
          revision,
          command.expectedRevision < revision ? 'stale' : 'ahead',
        ),
      );
    }
    if (lifecycle.lifecycle_state === 'provisioning') {
      throw new MatchBattleError('MATCH_STATE_UNAVAILABLE');
    }
    if (lifecycle.lifecycle_state !== 'active') {
      return this.persistRejectedCommandResult(
        actingSeat,
        command,
        identity,
        this.actionOrTerminalCommandResult(command, 'MATCH_ALREADY_TERMINAL', revision),
      );
    }
    runtime ??= this.requireBattleRuntime();
    if (runtime.commandRevision() !== revision) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }
    const alreadyFinished = runtime.result();
    if (alreadyFinished) {
      await this.persistBattleTerminal(
        lifecycle,
        this.finishedTerminalResult(alreadyFinished),
      );
      return this.persistRejectedCommandResult(
        actingSeat,
        command,
        identity,
        this.actionOrTerminalCommandResult(command, 'MATCH_ALREADY_TERMINAL', revision),
      );
    }

    if (revision >= MAX_MATCH_REVISION) {
      throw new MatchBattleError('MATCH_COMMAND_CAPACITY_EXCEEDED');
    }
    const action = parseMatchAction(command.action);
    if (!action) {
      return this.persistRejectedCommandResult(
        actingSeat,
        command,
        identity,
        this.actionOrTerminalCommandResult(command, 'MATCH_ACTION_INVALID', revision),
      );
    }
    // OLG-303: 設計11.5のチェスクロック（規則1）。actingSeatがちょうどpvp-clockの
    // 意思決定者と一致する時だけ評価する（一致しない=手番違いのcommandはこの後
    // prepareActorActionのBATTLE_NOT_ACTING_PLAYER_TURNで従来通りrejectされる）。
    // clock行が未初期化/desyncしている場合はfail openで既存のstateをそのまま引き継ぐ
    // （次のschedulePvpDecisionで自己修復する）。
    let pvpClockBaseState: PvpClockState | null = null;
    if (lifecycle.match_kind === 'pvp') {
      const clockRow = this.loadPvpClockRow();
      const parsedClock = clockRow ? parsePvpClockRow(clockRow) : null;
      pvpClockBaseState =
        parsedClock?.state ?? createPvpClockState(DEFAULT_PVP_CLOCK_PRESET);
      // OLG-303: decision_seat/decision_kindが今のphaseと食い違っていたら（例: charge等
      // pvpClock対象外フェーズを経由した直後）評価しない。stale値を信用してTIMEOUTを
      // 誤判定しないためのfail open（budget/streakの数値だけはbaseStateとして引き継ぐ）。
      if (
        parsedClock &&
        parsedClock.decisionSeat === actingSeat &&
        parsedClock.decisionKind === pvpDecisionKindForPhase(runtime.status().phase)
      ) {
        const now = Date.now();
        const evaluation = evaluateDecision(
          parsedClock.state,
          actingSeat,
          parsedClock.decisionKind,
          parsedClock.decisionStartedAtMs,
          now,
        );
        if (evaluation.outcome === 'timeout-loss') {
          await this.terminatePvpForTimeout(lifecycle, actingSeat);
          return this.persistRejectedCommandResult(
            actingSeat,
            command,
            identity,
            this.actionOrTerminalCommandResult(command, 'MATCH_ALREADY_TERMINAL', revision),
          );
        }
        const resolved = resolveDecision(parsedClock.state, actingSeat, parsedClock.decisionKind, {
          remainingBudgetMs: evaluation.remainingBudgetMs,
          auto: false,
        });
        if (resolved.outcome.result === 'timeout-loss') {
          // 理論上ほぼ起こらない（直前のevaluateDecisionで既にremainingBudgetMs>0を
          // 確認済み）が、fail closedで同じ終端処理へ合流する。
          await this.terminatePvpForTimeout(lifecycle, actingSeat);
          return this.persistRejectedCommandResult(
            actingSeat,
            command,
            identity,
            this.actionOrTerminalCommandResult(command, 'MATCH_ALREADY_TERMINAL', revision),
          );
        }
        pvpClockBaseState = resolved.state;
      }
    }
    let prepared: ReturnType<EngineBattleAdapter['prepareHumanAction']>;
    try {
      // OLG-301: match_kind==='pvp'の行だけprepareActorAction（NPC pump無し・actingSeatの
      // engine PlayerIndexで手番検査）を使う。NPC戦（既定）はprepareHumanActionのまま無改修。
      prepared =
        lifecycle.match_kind === 'pvp'
          ? runtime.prepareActorAction(enginePlayerForSeat(actingSeat), action)
          : runtime.prepareHumanAction(action);
    } catch (error) {
      if (error instanceof EngineBattleAdapterError) {
        // OLG-301: NPC戦のBATTLE_NOT_HUMAN_TURNは「ここまでの事前チェックが保証しているはず
        // の不変条件が崩れた場合のみ起こる」異常系だが、PvPのBATTLE_NOT_ACTING_PLAYER_TURNは
        // 相手の手番にcommandを送る、という通常起こりうるclient入力である。どちらも
        // browserからはactionが今は通らない、という同じ意味の応答にしてよいため
        // MATCH_ACTION_INVALIDのrejectedへ丸める（fail closed。盤面は変更しない）。
        if (
          error.code === 'BATTLE_ACTION_INVALID' ||
          error.code === 'BATTLE_NOT_ACTING_PLAYER_TURN'
        ) {
          return this.persistRejectedCommandResult(
            actingSeat,
            command,
            identity,
            this.actionOrTerminalCommandResult(command, 'MATCH_ACTION_INVALID', revision),
          );
        }
        // BATTLE_ENGINE_FAILURE/BATTLE_RUNTIME_INVALID/BATTLE_NPC_WATCHDOG_EXCEEDED/
        // BATTLE_NOT_HUMAN_TURN/BATTLE_NOT_PVP_RUNTIMEはここまでの事前チェックが
        // 保証しているはずの不変条件が崩れた場合のみ起こる。何も永続化する前なので
        // MatchBattleErrorCodeの契約内へfail closedする。
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      throw error;
    }
    const nextRevision = parseMatchRevision(revision + 1);
    if (
      nextRevision === null ||
      runtime.commandRevision() !== revision ||
      prepared.nextRuntime.commandRevision() !== nextRevision
    ) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }
    // OLG-303: このcommandで試合が終わるならpvp-clockの次の意思決定は無い（終端側で
    // deadlineを消す）。続くならprepared.transition.status（この一手を適用した直後の
    // phase/actingPlayer）を次の意思決定として確定する。
    const pvpClockUpdate: PvpClockCommandUpdate =
      pvpClockBaseState && prepared.nextRuntime.result() === null
        ? { state: pvpClockBaseState, status: prepared.transition.status }
        : null;
    return this.persistAcceptedCommandResult(
      lifecycle,
      actingSeat,
      runtime,
      prepared.nextRuntime,
      prepared.transition.steps,
      command,
      identity,
      revision,
      nextRevision,
      pvpClockUpdate,
    );
  }

  /** 相手手札・山札・seedを含むため、OLG-124のprojection前はRPC内部専用。 */
  async getNpcBattleSnapshot(
    principal: MatchSessionPrincipal,
  ): Promise<AuthoritativeBattleSnapshot> {
    if (!isExactPrincipal(principal)) {
      throw new MatchBattleError('MATCH_BATTLE_INPUT_INVALID');
    }
    return this.withOperationLock(async () => {
      const seat = this.resolveActingSeat(principal);
      const lifecycle = await this.reconcileFinishedRuntime(
        this.requireBattleLifecycle(principal, true, seat),
      );
      if (lifecycle.lifecycle_state !== 'active') {
        throw new MatchBattleError('MATCH_BATTLE_ALREADY_TERMINAL');
      }
      return this.requireBattleRuntime().authoritativeSnapshot();
    });
  }

  /**
   * OLG-302: player-1固定だったaccess判定/戻り値をresolveActingSeatで解決したseatへ一般化。
   * NPC戦(match_kind!=='pvp')はresolveActingSeatが常にplayer-1へ収束するため無改修のまま動く。
   */
  async getNpcBattleLifecycle(principal: MatchSessionPrincipal): Promise<NpcBattleLifecycle> {
    if (!isExactPrincipal(principal)) {
      throw new MatchBattleError('MATCH_BATTLE_INPUT_INVALID');
    }
    return this.withOperationLock(async () => {
      const seat = this.resolveActingSeat(principal);
      const lifecycle = await this.reconcileFinishedRuntime(
        this.requireBattleLifecycle(principal, false, seat),
      );
      if (lifecycle.lifecycle_state === 'active' && this.battleRuntime === null) {
        throw new MatchBattleError('MATCH_STATE_UNAVAILABLE');
      }
      return this.lifecycleFromRow(lifecycle, seat);
    });
  }

  async getNpcBattleResult(
    principal: MatchSessionPrincipal,
  ): Promise<NpcBattleTerminalResult | null> {
    if (!isExactPrincipal(principal)) {
      throw new MatchBattleError('MATCH_BATTLE_INPUT_INVALID');
    }
    return this.withOperationLock(async () => {
      const seat = this.resolveActingSeat(principal);
      const lifecycle = await this.reconcileFinishedRuntime(
        this.requireBattleLifecycle(principal, false, seat),
      );
      if (lifecycle.lifecycle_state === 'active' && this.battleRuntime === null) {
        throw new MatchBattleError('MATCH_STATE_UNAVAILABLE');
      }
      return this.lifecycleFromRow(lifecycle, seat).terminalResult;
    });
  }

  /** Coordinatorがserver-owned matchIdをpositive確認した後だけ呼ぶbrowser recovery read。 */
  async getNpcBattleRecoveryStatus(
    principal: MatchSessionPrincipal,
  ): Promise<NpcBattleRecoveryStatus> {
    if (!isExactPrincipal(principal)) {
      throw new MatchBattleError('MATCH_BATTLE_INPUT_INVALID');
    }
    return this.withOperationLock(async () => {
      const existing = this.battleLifecycleRow();
      if (!existing) {
        const matchId = this.ctx.id.name;
        if (!matchId || !NPC_MATCH_ID_PATTERN.test(matchId)) {
          throw new MatchBattleError('MATCH_BATTLE_NOT_STARTED');
        }
        return { state: 'provisioning', matchId };
      }
      const seat = this.resolveActingSeat(principal);
      const lifecycle = await this.reconcileFinishedRuntime(
        this.requireBattleLifecycle(principal, true, seat),
      );
      const stored = this.lifecycleFromRow(lifecycle, seat);
      return {
        state:
          stored.state === 'provisioning'
            ? 'provisioning'
            : stored.state === 'active'
              ? 'active'
              : 'terminal',
        matchId: stored.matchId,
      };
    });
  }

  /** ACK-only保存値をexact commandIdで読む。unknown IDは台帳を増やさずnullへ収束する。 */
  async getNpcBattleReceipt(
    input: GetNpcBattleReceiptInput,
  ): Promise<MatchCommandResult | null> {
    validateGetNpcBattleReceiptInput(input);
    return this.withOperationLock(async () => {
      const seat = this.resolveActingSeat(input.principal);
      const lifecycle = await this.reconcileFinishedRuntime(
        this.requireBattleLifecycle(input.principal, true, seat),
      );
      const commandId = parseMatchCommandId(input.commandId)!;
      const row = this.ctx.storage.sql.exec<Pick<
        BattleCommandRow,
        'command_id' | 'match_id' | 'seat_id' | 'receipt_json'
      >>(
        `SELECT command_id, match_id, seat_id, receipt_json
           FROM match_battle_command WHERE command_id = ?`,
        commandId,
      ).toArray()[0];
      if (!row) return null;
      const receipt = parseMatchCommandResult(
        decodePersistedJson(row.receipt_json, MAX_PERSISTED_RECEIPT_BYTES),
      );
      if (
        !receipt ||
        row.command_id !== commandId ||
        row.match_id !== lifecycle.match_id ||
        row.seat_id !== seat ||
        receipt.matchId !== lifecycle.match_id ||
        receipt.commandId !== commandId
      ) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      return receipt;
    });
  }

  /** hash/turn数/seedを含む内部resultを出さず、browser-safe terminal summaryだけを返す。 */
  async getNpcBattlePublicResult(
    principal: MatchSessionPrincipal,
  ): Promise<MatchTerminalProjection | null> {
    if (!isExactPrincipal(principal)) {
      throw new MatchBattleError('MATCH_BATTLE_INPUT_INVALID');
    }
    return this.withOperationLock(async () => {
      const seat = this.resolveActingSeat(principal);
      const lifecycle = await this.reconcileFinishedRuntime(
        this.requireBattleLifecycle(principal, true, seat),
      );
      return this.terminalProjectionFor(this.lifecycleFromRow(lifecycle, seat));
    });
  }

  /**
   * OLG-305 残り: 招待観戦のMatchDO側配線。principal/seatを一切持たない読み取り専用RPC
   * — 観戦権そのものはRoomCoordinatorDOのspectatorToken検査(roomAccessController.ts)が
   * 呼び出し前に確定させる前提で、このメソッドはそれを信頼して呼ばれる。
   * NPC戦(match_kind!=='pvp')は観戦対象外としてfail closedする(招待観戦はPvP専用)。
   * player projectionのredactionを流用せず、createSpectatorBattleProjection(OLG-305の
   * allowlist)だけを経由するのはplayerProjectionForと同じtrust boundary方針。
   *
   * projectionはJSON文字列で返す(`players`がtupleを持つため、Workers RPCの型推論が
   * tupleをarrayへ広げてしまいwrangler types --checkが失敗する既知の制約を回避する)。
   * 呼び出し側(roomAccessController.ts)はparseMatchSpectatorProjectionで再検査してから使う。
   */
  async getSpectatorProjection(): Promise<
    { state: 'ready'; projectionJson: string } | { state: 'provisioning' }
  > {
    return this.withOperationLock(async () => {
      const existing = this.battleLifecycleRow();
      if (!existing) return { state: 'provisioning' } as const;
      if (existing.match_kind !== 'pvp') {
        throw new MatchBattleError('MATCH_BATTLE_ACCESS_DENIED');
      }
      const reconciled = await this.reconcileFinishedRuntime(existing);
      const lifecycle = this.lifecycleFromRow(reconciled, 'player-1');
      if (lifecycle.state === 'provisioning') return { state: 'provisioning' } as const;
      if (lifecycle.state === 'active' && this.battleRuntime === null) {
        throw new MatchBattleError('MATCH_STATE_UNAVAILABLE');
      }
      const matchId = parseMatchId(this.ctx.id.name);
      if (
        !matchId ||
        !this.battleProjectionCheckpoint ||
        this.battleProjectionCheckpoint.stepCount !== this.battleSteps.length
      ) {
        throw new MatchBattleError('MATCH_BATTLE_ACCESS_DENIED');
      }
      const projection = createSpectatorBattleProjection(this.battleProjectionCheckpoint, {
        matchId,
        revision: this.requireBattleRevision(),
        eventSequence: this.battleSteps.length,
        contentVersion: lifecycle.versions.contentVersion,
        formatVersionId: lifecycle.versions.formatVersionId,
        terminal: this.terminalProjectionFor(lifecycle),
      });
      return { state: 'ready', projectionJson: JSON.stringify(projection) } as const;
    });
  }

  async cancelNpcBattle(input: {
    principal: MatchSessionPrincipal;
    reason: NpcBattleCancellationReason;
  }): Promise<NpcBattleLifecycle> {
    if (
      !plainObject(input) ||
      !hasExactKeys(input, ['principal', 'reason']) ||
      !isExactPrincipal(input.principal) ||
      !isCancellationReason(input.reason)
    ) {
      throw new MatchBattleError('MATCH_BATTLE_INPUT_INVALID');
    }
    return this.withOperationLock(async () => {
      const seat = this.resolveActingSeat(input.principal);
      let lifecycle = this.requireBattleLifecycle(input.principal, false, seat);
      if (lifecycle.lifecycle_state === 'cancelled') {
        const stored = this.lifecycleFromRow(lifecycle, seat);
        if (stored.terminalResult?.kind === 'cancelled' && stored.terminalResult.reason === input.reason) {
          return stored;
        }
        throw new MatchBattleError('MATCH_BATTLE_ALREADY_TERMINAL');
      }
      if (lifecycle.lifecycle_state !== 'provisioning' && lifecycle.lifecycle_state !== 'active') {
        throw new MatchBattleError('MATCH_BATTLE_ALREADY_TERMINAL');
      }
      if (lifecycle.lifecycle_state === 'active' && this.battleRuntime === null) {
        throw new MatchBattleError('MATCH_STATE_UNAVAILABLE');
      }
      const authenticatedSockets = this.captureLifecycleAuthenticatedSockets(lifecycle);
      const finished = this.battleRuntime?.result() ?? null;
      if (finished) {
        lifecycle = await this.persistBattleTerminal(
          lifecycle,
          this.finishedTerminalResult(finished),
        );
        await this.deliverLifecycleTerminalProjection(authenticatedSockets, lifecycle);
        throw new MatchBattleError('MATCH_BATTLE_ALREADY_TERMINAL');
      }
      const status = this.battleRuntime?.status() ?? null;
      lifecycle = await this.persistBattleTerminal(lifecycle, {
        kind: 'cancelled',
        winner: null,
        reason: input.reason,
        turns: status?.turn ?? null,
        finalStateHash: status?.stateHash ?? null,
        appliedActions: status?.appliedActions ?? null,
      });
      await this.deliverLifecycleTerminalProjection(authenticatedSockets, lifecycle);
      return this.lifecycleFromRow(lifecycle, seat);
    });
  }

  async abandonNpcBattle(input: {
    principal: MatchSessionPrincipal;
    reason: NpcBattleAbandonReason;
  }): Promise<NpcBattleLifecycle> {
    if (
      !plainObject(input) ||
      !hasExactKeys(input, ['principal', 'reason']) ||
      !isExactPrincipal(input.principal) ||
      !isAbandonReason(input.reason)
    ) {
      throw new MatchBattleError('MATCH_BATTLE_INPUT_INVALID');
    }
    return this.withOperationLock(async () => {
      // OLG-301: NPC戦は常にplayer-1が離脱者（既存挙動）。PvPはprincipalがどちらのseatかを解決する。
      const actingSeat = this.resolveActingSeat(input.principal);
      let lifecycle = this.requireBattleLifecycle(input.principal, true, actingSeat);
      if (lifecycle.lifecycle_state === 'abandoned') {
        const stored = this.lifecycleFromRow(lifecycle, actingSeat);
        if (stored.terminalResult?.kind === 'abandoned' && stored.terminalResult.reason === input.reason) {
          return stored;
        }
        throw new MatchBattleError('MATCH_BATTLE_ALREADY_TERMINAL');
      }
      if (lifecycle.lifecycle_state !== 'active') {
        throw new MatchBattleError('MATCH_BATTLE_ALREADY_TERMINAL');
      }
      const authenticatedSockets = this.captureLifecycleAuthenticatedSockets(lifecycle);
      const runtime = this.requireBattleRuntime();
      const finished = runtime.result();
      if (finished) {
        lifecycle = await this.persistBattleTerminal(
          lifecycle,
          this.finishedTerminalResult(finished),
        );
        await this.deliverLifecycleTerminalProjection(authenticatedSockets, lifecycle);
        throw new MatchBattleError('MATCH_BATTLE_ALREADY_TERMINAL');
      }
      const status = runtime.status();
      // OLG-301: NPC戦(match_kind!=='pvp')は従来通りNPC固定勝ち。PvPは離脱していない側の
      // seatが勝つ（=actingSeatの相手のengine PlayerIndex）。
      const winner =
        lifecycle.match_kind === 'pvp'
          ? enginePlayerForSeat(otherSeat(actingSeat))
          : NPC_PLAYER;
      lifecycle = await this.persistBattleTerminal(lifecycle, {
        kind: 'abandoned',
        winner,
        reason: input.reason,
        turns: status.turn,
        finalStateHash: status.stateHash,
        appliedActions: status.appliedActions,
      });
      await this.deliverLifecycleTerminalProjection(authenticatedSockets, lifecycle);
      return this.lifecycleFromRow(lifecycle, actingSeat);
    });
  }

  /**
   * OLG-303: 設計11.5のTIMEOUT敗北（チェスクロック使い切り、または大きな時間切れの
   * 連続2回・合計3回）を、abandonNpcBattleと同じ'abandoned'終端パターン
   * （離脱していない側=winner、reason='timeout'）で確定する。OLG-404のレート反映は
   * 'abandoned'をkindだけで判定するため、この経路でも自動的にレート対象になる。
   * 呼び出し側は既にwithOperationLockの中にいる前提。
   */
  private async terminatePvpForTimeout(
    lifecycle: BattleLifecycleRow,
    loserSeat: MatchSeatId,
  ): Promise<BattleLifecycleRow> {
    const authenticatedSockets = this.captureLifecycleAuthenticatedSockets(lifecycle);
    const runtime = this.requireBattleRuntime();
    const finished = runtime.result();
    if (finished) {
      const finishedLifecycle = await this.persistBattleTerminal(
        lifecycle,
        this.finishedTerminalResult(finished),
      );
      this.clearPvpClockDeadline();
      await this.deliverLifecycleTerminalProjection(authenticatedSockets, finishedLifecycle);
      return finishedLifecycle;
    }
    const status = runtime.status();
    const winner = enginePlayerForSeat(otherSeat(loserSeat));
    const nextLifecycle = await this.persistBattleTerminal(lifecycle, {
      kind: 'abandoned',
      winner,
      reason: 'timeout',
      turns: status.turn,
      finalStateHash: status.stateHash,
      appliedActions: status.appliedActions,
    });
    this.clearPvpClockDeadline();
    await this.deliverLifecycleTerminalProjection(authenticatedSockets, nextLifecycle);
    return nextLifecycle;
  }

  async assignSeat(
    input: MatchSessionPrincipal & { seatId: MatchSeatId },
  ): Promise<SeatAssignmentResult> {
    if (!isPrincipal(input) || !isSeatId(input.seatId)) {
      throw new TypeError('MATCH_SEAT_ASSIGNMENT_INVALID');
    }
    return this.withOperationLock(() => this.assignSeatExclusive(input));
  }

  private async assignSeatExclusive(
    input: MatchSessionPrincipal & { seatId: MatchSeatId },
  ): Promise<SeatAssignmentResult> {
    const matchId = this.ctx.id.name;
    if (!matchId || !MATCH_ID_PATTERN.test(matchId)) {
      throw new TypeError('MATCH_IDENTITY_INVALID');
    }

    const lifecycle = this.battleLifecycleRow();
    if (
      lifecycle &&
      (lifecycle.lifecycle_state === 'finished' ||
        lifecycle.lifecycle_state === 'cancelled' ||
        lifecycle.lifecycle_state === 'abandoned' ||
        !samePrincipal(lifecycle, input, input.seatId))
    ) {
      return { state: 'conflict' };
    }

    if (this.hasLocalAssignmentConflict(input)) return { state: 'conflict' };

    const exactAssignment = this.ctx.storage.sql.exec<AssignmentReferenceRow>(
      `SELECT seat_id, account_id, session_id, session_version, assignment_version,
              coordinator_registration_id, coordinator_registration_epoch_ms
         FROM match_seat_assignment
        WHERE seat_id = ? AND account_id = ? AND session_id = ? AND session_version = ?`,
      input.seatId,
      input.accountId,
      input.sessionId,
      input.sessionVersion,
    ).toArray()[0];
    const coordinator = sessionCoordinatorStub(this.env, input.sessionId);
    if (
      exactAssignment &&
      typeof exactAssignment.coordinator_registration_id === 'string' &&
      UUID_PATTERN.test(exactAssignment.coordinator_registration_id) &&
      positiveInteger(exactAssignment.coordinator_registration_epoch_ms)
    ) {
      const reference: SessionMatchReferenceInput = {
        sessionId: input.sessionId,
        sessionVersion: input.sessionVersion,
        matchId,
        registrationId: exactAssignment.coordinator_registration_id,
        registrationEpochMs: exactAssignment.coordinator_registration_epoch_ms,
      };
      const status = await coordinator.checkMatch(reference);
      if (status.state === 'invalidated') {
        await this.invalidateSessionExclusive({
          sessionId: input.sessionId,
          invalidatedVersion: status.invalidatedVersion,
        });
        return { state: 'conflict' };
      }
      return status.state === 'registered' &&
        this.assignmentOwnsReference({
          seatId: input.seatId,
          accountId: input.accountId,
          ...reference,
        }) &&
        !this.hasLocalAssignmentConflict(input)
        ? {
            state: 'assigned',
            seatId: input.seatId,
            assignmentVersion: exactAssignment.assignment_version,
          }
        : { state: 'conflict' };
    }

    const pending = this.referenceWorkForSeat(input.seatId);
    let reference: MatchReferenceWork;
    if (
      pending?.work_kind === 'pending_assignment' &&
      pending.account_id === input.accountId &&
      pending.session_id === input.sessionId &&
      pending.session_version === input.sessionVersion &&
      pending.match_id === matchId
    ) {
      reference = this.referenceWorkFromRow(pending);
    } else {
      if (pending) {
        const cleaned = await this.retryReferenceCleanup(
          referenceCleanupDeadlineKey(pending.registration_id),
        );
        if (!cleaned) return { state: 'conflict' };
      }
      reference = {
        seatId: input.seatId,
        accountId: input.accountId,
        sessionId: input.sessionId,
        sessionVersion: input.sessionVersion,
        matchId,
        registrationId: crypto.randomUUID(),
        registrationEpochMs: this.nextReferenceEpoch(),
      };
      await this.persistPendingReference(reference);
    }

    let registration: SessionMatchRegistrationResult;
    try {
      registration = await coordinator.registerMatch(reference);
    } catch (error) {
      await this.scheduleReferenceCleanup(reference);
      throw error;
    }
    if (registration.state === 'invalidated') {
      this.clearReferenceCleanup(reference.registrationId);
      await this.invalidateSessionExclusive({
        sessionId: input.sessionId,
        invalidatedVersion: registration.invalidatedVersion,
      });
      return { state: 'conflict' };
    }
    if (registration.state === 'cancelled') {
      this.advanceReferenceEpoch(registration.cancelledThroughEpochMs);
      this.clearReferenceCleanup(reference.registrationId);
      return { state: 'conflict' };
    }
    if (registration.state === 'capacity_exceeded') {
      this.clearReferenceCleanup(reference.registrationId);
      return { state: 'conflict' };
    }

    let committed: {
      result: SeatAssignmentResult;
      referenceInstalled: boolean;
      displacedReference: MatchReferenceWork | null;
    };
    try {
      committed = await this.ctx.storage.transaction(async (transaction) => {
        const invalidation = this.ctx.storage.sql.exec<{ invalidated_version: number }>(
          `SELECT invalidated_version FROM match_session_invalidation WHERE session_id = ?`,
          input.sessionId,
        ).toArray()[0];
        if (invalidation && invalidation.invalidated_version > input.sessionVersion) {
          return {
            result: { state: 'conflict' } as const,
            referenceInstalled: false,
            displacedReference: null,
          };
        }

        const duplicate = this.ctx.storage.sql.exec<AssignmentRow>(
          `SELECT seat_id, account_id, session_id, session_version, assignment_version
             FROM match_seat_assignment
            WHERE (account_id = ? OR session_id = ?) AND seat_id <> ?`,
          input.accountId,
          input.sessionId,
          input.seatId,
        ).toArray();
        if (duplicate.length > 0) {
          return {
            result: { state: 'conflict' } as const,
            referenceInstalled: false,
            displacedReference: null,
          };
        }

        const current = this.ctx.storage.sql.exec<AssignmentReferenceRow>(
          `SELECT seat_id, account_id, session_id, session_version, assignment_version,
                  coordinator_registration_id, coordinator_registration_epoch_ms
             FROM match_seat_assignment WHERE seat_id = ?`,
          input.seatId,
        ).toArray()[0];
        const currentIsExact = Boolean(
          current &&
          current.account_id === input.accountId &&
          current.session_id === input.sessionId &&
          current.session_version === input.sessionVersion
        );
        if (current?.session_id === input.sessionId && current.account_id !== input.accountId) {
          return {
            result: { state: 'conflict' } as const,
            referenceInstalled: false,
            displacedReference: null,
          };
        }
        if (
          current?.session_id === input.sessionId &&
          current.account_id === input.accountId &&
          current.session_version > input.sessionVersion
        ) {
          return {
            result: { state: 'conflict' } as const,
            referenceInstalled: false,
            displacedReference: null,
          };
        }
        if (currentIsExact && current) {
          if (
            typeof current.coordinator_registration_id === 'string' &&
            UUID_PATTERN.test(current.coordinator_registration_id) &&
            positiveInteger(current.coordinator_registration_epoch_ms)
          ) {
            return {
              result: {
                state: 'assigned',
                seatId: input.seatId,
                assignmentVersion: current.assignment_version,
              } as const,
              referenceInstalled:
                current.coordinator_registration_id === reference.registrationId &&
                current.coordinator_registration_epoch_ms === reference.registrationEpochMs,
              displacedReference: null,
            };
          }
          this.ctx.storage.sql.exec(
            `UPDATE match_seat_assignment
                SET coordinator_registration_id = ?,
                    coordinator_registration_epoch_ms = ?, updated_at_ms = ?
              WHERE seat_id = ? AND assignment_version = ?`,
            reference.registrationId,
            reference.registrationEpochMs,
            Date.now(),
            input.seatId,
            current.assignment_version,
          );
          await this.commitReferenceInstallation(transaction, reference, null);
          return {
            result: {
              state: 'assigned',
              seatId: input.seatId,
              assignmentVersion: current.assignment_version,
            } as const,
            referenceInstalled: true,
            displacedReference: null,
          };
        }

        const assignmentVersion = (current?.assignment_version ?? 0) + 1;
        const displacedReference =
          current &&
          typeof current.coordinator_registration_id === 'string' &&
          UUID_PATTERN.test(current.coordinator_registration_id) &&
          positiveInteger(current.coordinator_registration_epoch_ms)
            ? {
                seatId: input.seatId,
                accountId: current.account_id,
                sessionId: current.session_id,
                sessionVersion: current.session_version,
                matchId,
                registrationId: current.coordinator_registration_id,
                registrationEpochMs: current.coordinator_registration_epoch_ms,
              }
            : null;
        this.ctx.storage.sql.exec(
          `DELETE FROM match_seat_token WHERE seat_id = ?`,
          input.seatId,
        );
        this.ctx.storage.sql.exec(
          `INSERT INTO match_seat_assignment (
             seat_id, account_id, session_id, session_version, assignment_version,
             coordinator_registration_id, coordinator_registration_epoch_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(seat_id) DO UPDATE SET
             account_id = excluded.account_id,
             session_id = excluded.session_id,
             session_version = excluded.session_version,
             assignment_version = excluded.assignment_version,
             coordinator_registration_id = excluded.coordinator_registration_id,
             coordinator_registration_epoch_ms = excluded.coordinator_registration_epoch_ms,
             updated_at_ms = excluded.updated_at_ms`,
          input.seatId,
          input.accountId,
          input.sessionId,
          input.sessionVersion,
          assignmentVersion,
          reference.registrationId,
          reference.registrationEpochMs,
          Date.now(),
        );
        await this.commitReferenceInstallation(
          transaction,
          reference,
          displacedReference,
        );
        return {
          result: { state: 'assigned', seatId: input.seatId, assignmentVersion } as const,
          referenceInstalled: true,
          displacedReference,
        };
      });
    } catch (error) {
      if (!this.assignmentOwnsReference(reference)) {
        await this.scheduleReferenceCleanup(reference);
      }
      throw error;
    }

    if (committed.result.state === 'assigned') {
      this.closeStaleSeatConnections(
        committed.result.seatId,
        committed.result.assignmentVersion,
      );
    }
    if (!committed.referenceInstalled && !this.assignmentOwnsReference(reference)) {
      await this.unregisterReference(reference, coordinator);
    }
    if (committed.displacedReference) {
      await this.unregisterReference(committed.displacedReference);
    }
    return committed.result;
  }

  async issueSeatToken(principal: MatchSessionPrincipal): Promise<SeatTokenIssueResult> {
    if (!isPrincipal(principal)) throw new TypeError('MATCH_SESSION_PRINCIPAL_INVALID');
    const config = createSessionRuntimeConfig(this.env);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const seatToken = generateSeatToken();
      const tokenDigest = await seatTokenDigestHex(seatToken, config.cryptoKeys.activeHmac);
      const result = this.ctx.storage.transactionSync(() => {
          const now = Date.now();
          this.ctx.storage.sql.exec(
            `DELETE FROM match_seat_token
              WHERE expires_at_ms <= ? OR consumed_at_ms IS NOT NULL`,
            now,
          );
          const existingDigest = this.ctx.storage.sql.exec<{ found: number }>(
            `SELECT 1 AS found FROM match_seat_token
              WHERE token_digest = ? AND digest_key_version = ?`,
            tokenDigest,
            config.cryptoKeys.activeHmac.keyVersion,
          ).toArray();
          if (existingDigest.length > 0) return { state: 'collision' } as const;
          const assignment = this.ctx.storage.sql.exec<AssignmentRow>(
            `SELECT assignment.seat_id, assignment.account_id, assignment.session_id,
                    assignment.session_version, assignment.assignment_version
               FROM match_seat_assignment AS assignment
              WHERE assignment.account_id = ?
                AND assignment.session_id = ?
                AND assignment.session_version = ?
                AND assignment.coordinator_registration_id IS NOT NULL
                AND assignment.coordinator_registration_epoch_ms IS NOT NULL
                AND NOT EXISTS (
                  SELECT 1 FROM match_session_invalidation AS invalidation
                   WHERE invalidation.session_id = assignment.session_id
                     AND invalidation.invalidated_version > assignment.session_version
                )`,
            principal.accountId,
            principal.sessionId,
            principal.sessionVersion,
          ).toArray();
          if (assignment.length !== 1) return { state: 'not_assigned' } as const;
          const active = this.ctx.storage.sql.exec<{ active_count: number }>(
            `SELECT COUNT(*) AS active_count FROM match_seat_token
              WHERE seat_id = ? AND assignment_version = ?
                AND consumed_at_ms IS NULL AND expires_at_ms > ?`,
            assignment[0]!.seat_id,
            assignment[0]!.assignment_version,
            now,
          ).one().active_count;
          if (active >= MAX_OUTSTANDING_SEAT_TOKENS) {
            return { state: 'rate_limited' } as const;
          }
          const expiresAtEpochMs = now + SEAT_TOKEN_TTL_MS;
          this.ctx.storage.sql.exec(
            `INSERT INTO match_seat_token (
               token_digest, digest_key_version, seat_id, account_id, session_id,
               session_version, assignment_version, issued_at_ms, expires_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            tokenDigest,
            config.cryptoKeys.activeHmac.keyVersion,
            assignment[0]!.seat_id,
            assignment[0]!.account_id,
            assignment[0]!.session_id,
            assignment[0]!.session_version,
            assignment[0]!.assignment_version,
            now,
            expiresAtEpochMs,
          );
          return { state: 'issued', seatToken, expiresAtEpochMs } as const;
      });
      if (result.state === 'collision') continue;
      return result;
    }
    throw new Error('SEAT_TOKEN_ISSUE_UNAVAILABLE');
  }

  consumeSeatTokenCandidates(
    candidates: readonly TokenDigestCandidate[],
    principal: MatchSessionPrincipal,
    context: {
      connectionId: string;
      authDeadlineEpochMs: number;
      now?: number;
    },
  ): SeatTokenConsumeResult {
    validateCandidates(candidates);
    const now = context.now ?? Date.now();
    if (
      !isPrincipal(principal) ||
      !UUID_PATTERN.test(context.connectionId) ||
      !Number.isSafeInteger(context.authDeadlineEpochMs) ||
      context.authDeadlineEpochMs < 1 ||
      !Number.isSafeInteger(now) ||
      now < 0
    ) {
      throw new TypeError('SEAT_TOKEN_CONSUME_INVALID');
    }
    return this.ctx.storage.transactionSync(() => {
      const matches: TokenMatchRow[] = [];
      for (const candidate of candidates) {
        matches.push(
          ...this.ctx.storage.sql.exec<TokenMatchRow>(
            `SELECT token.token_digest, token.digest_key_version, token.seat_id,
                    token.assignment_version
               FROM match_seat_token AS token
               JOIN match_seat_assignment AS assignment
                 ON assignment.seat_id = token.seat_id
                AND assignment.assignment_version = token.assignment_version
                AND assignment.account_id = token.account_id
                AND assignment.session_id = token.session_id
                AND assignment.session_version = token.session_version
              WHERE token.token_digest = ?
                AND token.digest_key_version = ?
                AND token.account_id = ?
                AND token.session_id = ?
                AND token.session_version = ?
                AND token.consumed_at_ms IS NULL
                AND token.expires_at_ms > ?
                AND EXISTS (
                  SELECT 1 FROM do_deadline AS deadline
                   WHERE deadline.deadline_key = ?
                     AND deadline.deadline_kind = 'ws-auth'
                     AND deadline.due_at_ms = ?
                     AND deadline.due_at_ms > ?
                )
                AND NOT EXISTS (
                  SELECT 1 FROM match_session_invalidation AS invalidation
                   WHERE invalidation.session_id = token.session_id
                     AND invalidation.invalidated_version > token.session_version
                )`,
            candidate.digestHex,
            candidate.keyVersion,
            principal.accountId,
            principal.sessionId,
            principal.sessionVersion,
            now,
            pendingDeadlineKey(context.connectionId),
            context.authDeadlineEpochMs,
            now,
          ).toArray(),
        );
      }
      if (matches.length === 0) return { state: 'invalid' } as const;
      if (matches.length > 1) return { state: 'ambiguous' } as const;
      const match = matches[0]!;
      const consumed = this.ctx.storage.sql.exec<{
        seat_id: string;
        assignment_version: number;
      }>(
        `UPDATE match_seat_token
            SET consumed_at_ms = ?
          WHERE token_digest = ?
            AND digest_key_version = ?
            AND consumed_at_ms IS NULL
            AND expires_at_ms > ?
          RETURNING seat_id, assignment_version`,
        now,
        match.token_digest,
        match.digest_key_version,
        now,
      ).toArray();
      if (consumed.length !== 1 || !isSeatId(consumed[0]!.seat_id)) {
        return { state: 'invalid' } as const;
      }
      return {
        state: 'consumed',
        seatId: consumed[0]!.seat_id,
        assignmentVersion: consumed[0]!.assignment_version,
      } as const;
    });
  }

  async invalidateSession(input: {
    sessionId: string;
    invalidatedVersion: number;
  }): Promise<{ state: 'acknowledged'; closedConnections: number }> {
    if (!UUID_PATTERN.test(input.sessionId) || !positiveInteger(input.invalidatedVersion)) {
      throw new TypeError('SESSION_INVALIDATION_INVALID');
    }
    return this.withOperationLock(() => this.invalidateSessionExclusive(input));
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'GET') {
      return json({ error: 'METHOD_NOT_ALLOWED' }, { status: 405, headers: { Allow: 'GET' } });
    }
    if (!isWebSocketUpgrade(request)) {
      return json({ error: 'WEBSOCKET_UPGRADE_REQUIRED' }, { status: 426 });
    }
    const url = new URL(request.url);
    const matchId = matchIdFromPath(url.pathname);
    if (!matchId || url.search !== '' || this.ctx.id.name !== matchId) {
      return json({ error: 'INVALID_MATCH_PATH' }, { status: 400 });
    }

    const [client, server] = Object.values(new WebSocketPair());
    if (this.env.APP_ENV === 'local' && matchId === 'local-smoke') {
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ mode: 'diagnostic', matchId } satisfies DiagnosticAttachment);
      return new Response(null, { status: 101, webSocket: client });
    }

    const principal = internalPrincipal(request);
    if (!principal) return json({ error: 'SESSION_REQUIRED' }, { status: 401 });
    const connectionId = crypto.randomUUID();
    const authDeadlineEpochMs = Date.now() + SEAT_AUTH_FRAME_TIMEOUT_MS;
    this.ctx.storage.sql.exec(
      `INSERT INTO do_deadline (deadline_key, deadline_kind, due_at_ms)
       VALUES (?, 'ws-auth', ?)`,
      pendingDeadlineKey(connectionId),
      authDeadlineEpochMs,
    );
    try {
      await this.ensureNextAlarm();
    } catch {
      this.ctx.storage.sql.exec(
        `DELETE FROM do_deadline WHERE deadline_key = ?`,
        pendingDeadlineKey(connectionId),
      );
      return json({ error: 'MATCH_UNAVAILABLE' }, { status: 503 });
    }
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      mode: 'pending',
      matchId,
      connectionId,
      authDeadlineEpochMs,
      ...principal,
    } satisfies PendingAttachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = socket.deserializeAttachment() as ConnectionAttachment | null;
    if (!attachment) {
      socket.close(AUTHENTICATION_CLOSE_CODE, AUTHENTICATION_CLOSE_REASON);
      return;
    }
    if (attachment.mode === 'diagnostic') {
      if (typeof message !== 'string' || !message.startsWith(PROBE_PREFIX)) {
        socket.send('error:probe-only');
        return;
      }
      socket.send(`probe_ack:${attachment.matchId}:${message.slice(PROBE_PREFIX.length)}`);
      return;
    }
    if (attachment.mode === 'authenticated') {
      try {
        await this.withOperationLock(() =>
          this.handleAuthenticatedGameFrame(socket, attachment, message));
      } catch (error) {
        if (isDurableObjectResetError(error)) throw error;
        this.closeMatchSocket(
          socket,
          MATCH_UNAVAILABLE_CLOSE_CODE,
          MATCH_UNAVAILABLE_CLOSE_REASON,
        );
      }
      return;
    }

    if (attachment.mode === 'verifying') {
      await this.rejectPendingSocket(socket, attachment);
      return;
    }

    const now = Date.now();
    if (now >= attachment.authDeadlineEpochMs) {
      await this.rejectPendingSocket(socket, attachment);
      return;
    }
    try {
      const verifying = {
        ...attachment,
        mode: 'verifying',
      } satisfies VerifyingAttachment;
      socket.serializeAttachment(verifying);
      const frame = parseSeatAuthFrame(message);
      const config = createSessionRuntimeConfig(this.env);
      const candidates = await seatTokenDigestCandidates(frame.seatToken, config.cryptoKeys);
      await this.withOperationLock(async () => {
        const current = socket.deserializeAttachment() as ConnectionAttachment | null;
        if (
          current?.mode !== 'verifying' ||
          current.connectionId !== verifying.connectionId ||
          current.matchId !== verifying.matchId ||
          current.accountId !== verifying.accountId ||
          current.sessionId !== verifying.sessionId ||
          current.sessionVersion !== verifying.sessionVersion ||
          current.authDeadlineEpochMs !== verifying.authDeadlineEpochMs
        ) {
          this.closeMatchSocket(socket, AUTHENTICATION_CLOSE_CODE, AUTHENTICATION_CLOSE_REASON);
          return;
        }
        const consumed = this.consumeSeatTokenCandidates(candidates, verifying, {
          connectionId: verifying.connectionId,
          authDeadlineEpochMs: verifying.authDeadlineEpochMs,
        });
        if (consumed.state !== 'consumed') {
          await this.rejectPendingSocket(socket, verifying);
          return;
        }
        const authenticated = {
          mode: 'authenticated',
          matchId: verifying.matchId,
          connectionId: verifying.connectionId,
          accountId: verifying.accountId,
          sessionId: verifying.sessionId,
          sessionVersion: verifying.sessionVersion,
          seatId: consumed.seatId,
          assignmentVersion: consumed.assignmentVersion,
          projectionVersion: MATCH_PLAYER_PROJECTION_VERSION,
          viewerEventVersion: MATCH_VIEWER_EVENT_VERSION,
          viewerEventSequence: frame.resume?.lastEventSequence ?? 0,
        } satisfies AuthenticatedAttachment;
        socket.serializeAttachment(authenticated);
        this.ctx.storage.sql.exec(
          `DELETE FROM do_deadline WHERE deadline_key = ?`,
          pendingDeadlineKey(verifying.connectionId),
        );
        // OLG-303 規則2: 再接続に成功したので、切断猶予中だったなら解除して規則1へ戻す。
        this.markSeatReconnected(verifying.matchId, consumed.seatId);
        await this.ensureNextAlarm();
        await this.sendAuthenticatedReady(socket, authenticated, frame.resume !== null);
      });
    } catch (error) {
      if (isDurableObjectResetError(error)) throw error;
      const current = socket.deserializeAttachment() as ConnectionAttachment | null;
      if (current?.mode === 'pending' || current?.mode === 'verifying') {
        await this.rejectPendingSocket(socket, current);
      } else if (current?.mode === 'authenticated') {
        this.closeMatchSocket(
          socket,
          MATCH_UNAVAILABLE_CLOSE_CODE,
          MATCH_UNAVAILABLE_CLOSE_REASON,
        );
      } else {
        socket.close(AUTHENTICATION_CLOSE_CODE, AUTHENTICATION_CLOSE_REASON);
      }
    }
  }

  async webSocketClose(socket: WebSocket): Promise<void> {
    await this.withOperationLock(async () => {
      await this.removePendingDeadline(socket);
      await this.handleAuthenticatedSocketDisconnect(socket);
    });
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    await this.withOperationLock(async () => {
      await this.removePendingDeadline(socket);
      await this.handleAuthenticatedSocketDisconnect(socket);
    });
  }

  /**
   * OLG-303 規則2: 認証済みsocketの切断(close/error)を検知する。同一seatの他のtab(複数タブ)が
   * まだ接続中なら何もしない。全socketが切断された時だけpvp_clockへ切断時刻を記録し、
   * そのseatが意思決定中ならdeadlineを切断猶予(90秒/ゆっくりpresetは180秒)まで前倒しする。
   */
  private async handleAuthenticatedSocketDisconnect(socket: WebSocket): Promise<void> {
    const attachment = socket.deserializeAttachment() as ConnectionAttachment | null;
    if (!attachment || attachment.mode !== 'authenticated') return;
    const remaining = this.authenticatedSocketsForSeat(attachment.matchId, attachment.seatId, socket);
    if (remaining.length > 0) return;
    this.markSeatDisconnected(attachment.matchId, attachment.seatId, Date.now());
    await this.ensureNextAlarm();
  }

  /** 同じmatch/seatの、指定socket以外の認証済みsocket一覧（複数タブ判定用）。 */
  private authenticatedSocketsForSeat(
    matchId: string,
    seat: MatchSeatId,
    exclude: WebSocket,
  ): WebSocket[] {
    return this.ctx.getWebSockets().filter((candidate) => {
      if (candidate === exclude) return false;
      const candidateAttachment = candidate.deserializeAttachment() as unknown;
      return (
        isExactAuthenticatedAttachment(candidateAttachment) &&
        candidateAttachment.matchId === matchId &&
        candidateAttachment.seatId === seat
      );
    });
  }

  /**
   * OLG-303 規則2: pvp_clockの切断/再接続状態を更新し、そのseatが現在の意思決定者なら
   * deadlineを引き直す。match_kind!=='pvp'、試合が進行中でない、pvp_clock行がまだ無い
   * （意思決定計測が始まっていない）のいずれかならfail closedで何もしない。
   * 呼び出し側は既にwithOperationLockの中にいる前提。
   */
  private applyPvpClockConnectionTransition(
    matchId: string,
    seat: MatchSeatId,
    transition: (state: PvpClockState) => PvpClockState,
  ): void {
    const lifecycle = this.battleLifecycleRow();
    if (
      !lifecycle ||
      lifecycle.match_id !== matchId ||
      lifecycle.match_kind !== 'pvp' ||
      lifecycle.lifecycle_state !== 'active'
    ) {
      return;
    }
    const row = this.loadPvpClockRow();
    const parsed = row ? parsePvpClockRow(row) : null;
    if (!parsed) return;
    const nextState = transition(parsed.state);
    this.writePvpClockState(nextState, parsed.decisionSeat, parsed.decisionKind, parsed.decisionStartedAtMs);
    if (parsed.decisionSeat === seat) {
      this.upsertPvpClockDeadline(
        pvpClockDeadlineAtMs(nextState, parsed.decisionSeat, parsed.decisionKind, parsed.decisionStartedAtMs),
      );
    }
  }

  private markSeatDisconnected(matchId: string, seat: MatchSeatId, nowEpochMs: number): void {
    this.applyPvpClockConnectionTransition(matchId, seat, (state) =>
      applyDisconnect(state, seat, nowEpochMs));
  }

  private markSeatReconnected(matchId: string, seat: MatchSeatId): void {
    this.applyPvpClockConnectionTransition(matchId, seat, (state) => applyReconnect(state, seat));
  }

  async alarm(): Promise<void> {
    await this.withOperationLock(async () => {
      const now = Date.now();
      const dueWebSocketKeys = new Set(
        this.ctx.storage.sql.exec<{ deadline_key: string }>(
          `SELECT deadline_key FROM do_deadline
            WHERE deadline_kind = 'ws-auth' AND due_at_ms <= ?`,
          now,
        ).toArray().map((row) => row.deadline_key),
      );
      for (const socket of this.ctx.getWebSockets()) {
        const attachment = socket.deserializeAttachment() as ConnectionAttachment | null;
        if (
          (attachment?.mode === 'pending' || attachment?.mode === 'verifying') &&
          dueWebSocketKeys.has(pendingDeadlineKey(attachment.connectionId)) &&
          attachment.authDeadlineEpochMs <= now
        ) {
          socket.close(AUTHENTICATION_CLOSE_CODE, AUTHENTICATION_CLOSE_REASON);
        }
      }
      this.ctx.storage.sql.exec(
        `DELETE FROM do_deadline
          WHERE deadline_kind = 'ws-auth' AND due_at_ms <= ?`,
        now,
      );
      const dueReferenceWork = this.ctx.storage.sql.exec<{
        deadline_key: string;
        deadline_kind: string;
      }>(
        `SELECT deadline_key, deadline_kind FROM do_deadline
          WHERE deadline_kind IN (?, ?) AND due_at_ms <= ?
          ORDER BY due_at_ms, deadline_key
          LIMIT ?`,
        REFERENCE_CLEANUP_DEADLINE_KIND,
        TERMINAL_RELEASE_DEADLINE_KIND,
        Date.now(),
        REFERENCE_CLEANUP_BATCH_SIZE,
      ).toArray()[0];
      if (dueReferenceWork?.deadline_kind === REFERENCE_CLEANUP_DEADLINE_KIND) {
        await this.retryReferenceCleanup(dueReferenceWork.deadline_key);
      } else if (dueReferenceWork?.deadline_kind === TERMINAL_RELEASE_DEADLINE_KIND) {
        await this.retryTerminalRelease(dueReferenceWork.deadline_key);
      }
      const duePvpClock = this.ctx.storage.sql.exec<{ deadline_key: string }>(
        `SELECT deadline_key FROM do_deadline WHERE deadline_kind = ? AND due_at_ms <= ? LIMIT 1`,
        PVP_CLOCK_DEADLINE_KIND,
        Date.now(),
      ).toArray()[0];
      if (duePvpClock) {
        await this.processPvpClockDeadline(Date.now());
      }
      await this.rescheduleAfterAlarm();
    });
  }

  // auth frame起因の失敗（SEAT_AUTH_FRAME_TOO_LARGE／不正token／期限切れ等）は、
  // 認証確立前のsocketに対しては種別を問わず一律1008/AUTH_FAILEDへ畳む。
  // authenticated後のgame frameが1009(too large)/1008(invalid)を使い分けるのとは非対称だが、
  // 認証前は攻撃者へ失敗理由を渡さないfail closedを優先した意図的な設計。
  private async rejectPendingSocket(
    socket: WebSocket,
    attachment: PendingAttachment | VerifyingAttachment,
  ): Promise<void> {
    this.ctx.storage.sql.exec(
      `DELETE FROM do_deadline WHERE deadline_key = ?`,
      pendingDeadlineKey(attachment.connectionId),
    );
    socket.close(AUTHENTICATION_CLOSE_CODE, AUTHENTICATION_CLOSE_REASON);
    await this.ensureNextAlarm();
  }

  private async removePendingDeadline(socket: WebSocket): Promise<void> {
    const attachment = socket.deserializeAttachment() as ConnectionAttachment | null;
    if (attachment?.mode !== 'pending' && attachment?.mode !== 'verifying') return;
    this.ctx.storage.sql.exec(
      `DELETE FROM do_deadline WHERE deadline_key = ?`,
      pendingDeadlineKey(attachment.connectionId),
    );
    await this.ensureNextAlarm();
  }

  private sameAuthenticatedIdentity(
    left: AuthenticatedAttachment,
    right: AuthenticatedAttachment,
  ): boolean {
    return (
      left.mode === right.mode &&
      left.matchId === right.matchId &&
      left.connectionId === right.connectionId &&
      left.accountId === right.accountId &&
      left.sessionId === right.sessionId &&
      left.sessionVersion === right.sessionVersion &&
      left.seatId === right.seatId &&
      left.assignmentVersion === right.assignmentVersion &&
      left.projectionVersion === right.projectionVersion &&
      left.viewerEventVersion === right.viewerEventVersion
    );
  }

  private isSessionInvalidated(attachment: AuthenticatedAttachment): boolean {
    const invalidation = this.ctx.storage.sql.exec<{ invalidated_version: number }>(
      `SELECT invalidated_version FROM match_session_invalidation WHERE session_id = ?`,
      attachment.sessionId,
    ).toArray()[0];
    return Boolean(
      invalidation && invalidation.invalidated_version > attachment.sessionVersion,
    );
  }

  /** terminal commitでassignmentが消えた後も、既存socketのexact receipt再送だけを認可する。 */
  private isTerminalLifecycleOwner(
    lifecycle: BattleLifecycleRow | null | undefined,
    attachment: AuthenticatedAttachment,
  ): lifecycle is BattleLifecycleRow {
    if (!lifecycle) return false;
    const stored = this.lifecycleFromRow(lifecycle, attachment.seatId);
    return (
      stored.state !== 'provisioning' &&
      stored.state !== 'active' &&
      stored.assignmentVersion !== null &&
      stored.assignmentVersion === attachment.assignmentVersion &&
      stored.seatId === attachment.seatId &&
      samePrincipal(lifecycle, attachment, attachment.seatId)
    );
  }

  /** 同じviewerの複数tabだけ。将来PvPで相手seatへこのprojectionを転送してはいけない。 */
  private matchingSameViewerAuthenticatedSockets(
    owner: AuthenticatedAttachment,
  ): WebSocket[] {
    return this.ctx.getWebSockets().filter((candidate) => {
      const attachment = candidate.deserializeAttachment() as unknown;
      return (
        isExactAuthenticatedAttachment(attachment) &&
        attachment.matchId === owner.matchId &&
        attachment.accountId === owner.accountId &&
        attachment.sessionId === owner.sessionId &&
        attachment.sessionVersion === owner.sessionVersion &&
        attachment.seatId === owner.seatId &&
        attachment.assignmentVersion === owner.assignmentVersion
      );
    });
  }

  /**
   * OLG-303: OLG-302の既知残課題（このメソッドがplayer-1のsocketしか捕捉していなかった）
   * を解消し、match_kind==='pvp'ならplayer-2のsocketも合わせて捕捉する。
   * deliverLifecycleTerminalProjection側もseat別にprojectionを組み立てて配信先ごとに
   * 出し分けるよう改修済みなので、ここで両seat分を返しても相手視点の手札等が
   * 誤って配信されることはない。
   */
  private captureLifecycleAuthenticatedSockets(
    lifecycle: BattleLifecycleRow,
  ): Array<{ socket: WebSocket; attachment: AuthenticatedAttachment }> {
    const seats: MatchSeatId[] =
      lifecycle.match_kind === 'pvp' ? ['player-1', 'player-2'] : ['player-1'];
    const captured: Array<{ socket: WebSocket; attachment: AuthenticatedAttachment }> = [];
    for (const seat of seats) {
      let stored: NpcBattleLifecycle;
      try {
        stored = this.lifecycleFromRow(lifecycle, seat);
      } catch {
        // このseatの行がまだ未確定/不正なら配信対象に含めない（既存のfail-closed方針を踏襲）。
        continue;
      }
      if (stored.assignmentVersion === null) continue;
      for (const socket of this.ctx.getWebSockets()) {
        const attachment = socket.deserializeAttachment() as unknown;
        if (
          isExactAuthenticatedAttachment(attachment) &&
          attachment.matchId === stored.matchId &&
          attachment.accountId === stored.principal.accountId &&
          attachment.sessionId === stored.principal.sessionId &&
          attachment.sessionVersion === stored.principal.sessionVersion &&
          attachment.seatId === stored.seatId &&
          attachment.assignmentVersion === stored.assignmentVersion
        ) {
          captured.push({ socket, attachment });
        }
      }
    }
    return captured;
  }

  private terminalProjectionFor(
    lifecycle: NpcBattleLifecycle,
  ): MatchTerminalProjection | null {
    const terminal = lifecycle.terminalResult;
    if (!terminal) return null;
    if (terminal.kind === 'finished') {
      return {
        state: 'finished',
        winner: terminal.winner,
        reason: terminal.endReason,
      };
    }
    if (terminal.kind === 'cancelled') {
      return {
        state: 'cancelled',
        winner: null,
        reason: terminal.reason,
      };
    }
    return {
      state: 'abandoned',
      // OLG-301: NPC戦はterminal.winner===NPC_PLAYER固定のまま(挙動不変)。PvPは離脱して
      // いない側のseatになる。terminal.winnerは既にlifecycleFromRow/persistBattleTerminal
      // 経由で正しい値へ一般化済み。
      winner: terminal.winner,
      reason: terminal.reason,
    };
  }

  private playerProjectionFor(
    attachment: AuthenticatedAttachment,
    lifecycleRow: BattleLifecycleRow,
  ): MatchPlayerProjection {
    const lifecycle = this.lifecycleFromRow(lifecycleRow, attachment.seatId);
    const matchId = parseMatchId(this.ctx.id.name);
    if (
      !matchId ||
      lifecycle.matchId !== matchId ||
      lifecycle.seatId !== attachment.seatId ||
      lifecycle.assignmentVersion !== attachment.assignmentVersion ||
      !samePrincipal(lifecycleRow, attachment, attachment.seatId) ||
      !this.battleProjectionCheckpoint ||
      this.battleProjectionCheckpoint.stepCount !== this.battleSteps.length
    ) {
      throw new MatchBattleError('MATCH_BATTLE_ACCESS_DENIED');
    }
    return createPlayerBattleProjection(this.battleProjectionCheckpoint, {
      matchId,
      viewerSeat: attachment.seatId,
      revision: this.requireBattleRevision(),
      eventSequence: this.battleSteps.length,
      contentVersion: lifecycle.versions.contentVersion,
      formatVersionId: lifecycle.versions.formatVersionId,
      terminal: this.terminalProjectionFor(lifecycle),
    });
  }

  private viewerSyncFor(
    attachment: AuthenticatedAttachment,
    projection: MatchPlayerProjection,
    initialSnapshot: boolean,
  ): MatchViewerSync {
    const currentSequence = projection.eventSequence;
    if (
      projection.viewerSeat !== attachment.seatId ||
      projection.viewerEventVersion !== MATCH_VIEWER_EVENT_VERSION ||
      currentSequence !== this.battleSteps.length
    ) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }
    if (initialSnapshot) {
      return {
        type: 'matchViewerSync',
        mode: 'snapshot',
        reason: 'initial',
        eventSequence: currentSequence,
      };
    }
    const after = attachment.viewerEventSequence;
    if (after > currentSequence) {
      return {
        type: 'matchViewerSync',
        mode: 'snapshot',
        reason: 'cursor_ahead',
        eventSequence: currentSequence,
      };
    }
    if (currentSequence - after > MAX_MATCH_RESUME_EVENT_BATCHES) {
      return {
        type: 'matchViewerSync',
        mode: 'snapshot',
        reason: 'cursor_gap',
        eventSequence: currentSequence,
      };
    }
    const batches: MatchViewerEventBatch[] = this.battleSteps
      .slice(after)
      .map((step) => createMatchViewerEventBatch(step, attachment.seatId));
    return {
      type: 'matchViewerSync',
      mode: 'delta',
      afterEventSequence: after,
      batches,
    };
  }

  private serializeViewerFrame(
    attachment: AuthenticatedAttachment,
    projection: MatchPlayerProjection,
    receipt: MatchCommandResult | null,
    initialSnapshot = false,
  ): string {
    let sync = this.viewerSyncFor(attachment, projection, initialSnapshot);
    const frame = (): MatchServerFrame => receipt
      ? { type: 'matchCommandUpdate', receipt, projection, sync }
      : { type: 'matchProjection', projection, sync };
    try {
      return serializeMatchServerFrame(frame());
    } catch (error) {
      if (
        !(error instanceof MatchWireFrameError) ||
        error.code !== 'MATCH_FRAME_OUTPUT_TOO_LARGE' ||
        sync.mode !== 'delta'
      ) {
        throw error;
      }
      sync = {
        type: 'matchViewerSync',
        mode: 'snapshot',
        reason: 'delta_too_large',
        eventSequence: projection.eventSequence,
      };
      return serializeMatchServerFrame(frame());
    }
  }

  private advanceViewerCursor(
    socket: WebSocket,
    attachment: AuthenticatedAttachment,
    eventSequence: number,
  ): void {
    socket.serializeAttachment({
      ...attachment,
      viewerEventSequence: eventSequence,
    } satisfies AuthenticatedAttachment);
  }

  private closeMatchSocket(socket: WebSocket, code: number, reason: string): void {
    try {
      socket.close(code, reason);
    } catch {
      // terminal commitや他socketへの配信を、個別socketのclose失敗で巻き戻さない。
    }
  }

  private async sendAuthenticatedReady(
    socket: WebSocket,
    expected: AuthenticatedAttachment,
    resumeRequested: boolean,
  ): Promise<void> {
    const current = socket.deserializeAttachment() as unknown;
    if (
      !isExactAuthenticatedAttachment(current) ||
      !this.sameAuthenticatedIdentity(current, expected) ||
      current.matchId !== this.ctx.id.name
    ) {
      this.closeMatchSocket(socket, AUTHENTICATION_CLOSE_CODE, AUTHENTICATION_CLOSE_REASON);
      return;
    }
    if (this.isSessionInvalidated(current)) {
      this.closeMatchSocket(socket, AUTHENTICATION_CLOSE_CODE, SESSION_CLOSE_REASON);
      return;
    }
    if (!this.isCurrentAssignment(current)) {
      this.closeMatchSocket(socket, AUTHENTICATION_CLOSE_CODE, SEAT_CLOSE_REASON);
      return;
    }

    const lifecycle = this.battleLifecycleRow();
    // withOperationLockがstartNpcBattleExclusiveとこの認証完了処理を直列化するため、
    // 通常経路では'provisioning'を観測しない（HTTPレスポンスを返す前に'active'か終了状態へ遷移済み）。
    // 到達し得るのはprocess evictionでprovisioning行だけが永続化された直後の再接続のみで、
    // その場合もprojectionを送らずauth_okのみで応答するfail-closedな防御である。
    if (!lifecycle || lifecycle.lifecycle_state === 'provisioning') {
      try {
        socket.send('auth_ok');
      } catch {
        this.closeMatchSocket(socket, MATCH_UNAVAILABLE_CLOSE_CODE, MATCH_UNAVAILABLE_CLOSE_REASON);
      }
      return;
    }

    let projection: MatchPlayerProjection;
    let encodedProjection: string;
    try {
      projection = this.playerProjectionFor(current, lifecycle);
      encodedProjection = this.serializeViewerFrame(
        current,
        projection,
        null,
        !resumeRequested,
      );
    } catch (error) {
      if (
        error instanceof MatchBattleError ||
        error instanceof EngineBattleAdapterError ||
        error instanceof ViewerEventProjectionError ||
        error instanceof MatchWireFrameError
      ) {
        this.closeMatchSocket(socket, MATCH_UNAVAILABLE_CLOSE_CODE, MATCH_UNAVAILABLE_CLOSE_REASON);
        return;
      }
      throw error;
    }
    try {
      socket.send('auth_ok');
      socket.send(encodedProjection);
      this.advanceViewerCursor(socket, current, projection.eventSequence);
    } catch {
      this.closeMatchSocket(socket, MATCH_UNAVAILABLE_CLOSE_CODE, MATCH_UNAVAILABLE_CLOSE_REASON);
    }
  }

  private async deliverMatchProjection(
    origin: WebSocket,
    recipients: readonly WebSocket[],
    projection: MatchPlayerProjection,
    receipt: MatchCommandResult | null,
  ): Promise<void> {
    const affected = recipients.includes(origin) ? [...recipients] : [origin, ...recipients];
    const deliveries: Array<{
      socket: WebSocket;
      attachment: AuthenticatedAttachment;
      payload: string;
    }> = [];
    try {
      for (const socket of affected) {
        const attachment = socket.deserializeAttachment() as unknown;
        if (
          !isExactAuthenticatedAttachment(attachment) ||
          attachment.matchId !== projection.matchId ||
          attachment.seatId !== projection.viewerSeat
        ) {
          throw new MatchBattleError('MATCH_BATTLE_ACCESS_DENIED');
        }
        deliveries.push({
          socket,
          attachment,
          payload: this.serializeViewerFrame(
            attachment,
            projection,
            socket === origin ? receipt : null,
          ),
        });
      }
    } catch (error) {
      if (
        !(error instanceof MatchWireFrameError) &&
        !(error instanceof MatchBattleError) &&
        !(error instanceof ViewerEventProjectionError)
      ) {
        throw error;
      }
      for (const socket of affected) {
        this.closeMatchSocket(
          socket,
          MATCH_UNAVAILABLE_CLOSE_CODE,
          MATCH_UNAVAILABLE_CLOSE_REASON,
        );
      }
      return;
    }

    for (const delivery of deliveries) {
      try {
        delivery.socket.send(delivery.payload);
        this.advanceViewerCursor(
          delivery.socket,
          delivery.attachment,
          projection.eventSequence,
        );
      } catch {
        this.closeMatchSocket(
          delivery.socket,
          MATCH_UNAVAILABLE_CLOSE_CODE,
          MATCH_UNAVAILABLE_CLOSE_REASON,
        );
      }
    }

    if (!projection.terminal) return;
    await this.runBattleWireCutpoint(
      () => this.afterTerminalFrameSend(),
      'MATCH_TERMINAL_POST_SEND_FAILED',
    );
    for (const socket of affected) {
      this.closeMatchSocket(socket, MATCH_ENDED_CLOSE_CODE, MATCH_ENDED_CLOSE_REASON);
    }
    await this.runBattleWireCutpoint(
      () => this.afterTerminalSocketsClose(),
      'MATCH_TERMINAL_POST_CLOSE_FAILED',
    );
  }

  /**
   * OLG-303: captureLifecycleAuthenticatedSockets が両seat分のsocketを返すようになったため、
   * ここでseatごとにgroup化してから個別にprojectionを組み立てて配信する。1つのprojectionを
   * 全recipientへ配信していた旧実装だと相手視点のprojection（相手の手札等）が誤って配信される
   * ため、必ずseat別に分けて呼ぶこと。
   */
  private async deliverLifecycleTerminalProjection(
    captured: readonly { socket: WebSocket; attachment: AuthenticatedAttachment }[],
    lifecycle: BattleLifecycleRow,
  ): Promise<void> {
    const bySeat = new Map<
      MatchSeatId,
      Array<{ socket: WebSocket; attachment: AuthenticatedAttachment }>
    >();
    for (const entry of captured) {
      const group = bySeat.get(entry.attachment.seatId);
      if (group) group.push(entry);
      else bySeat.set(entry.attachment.seatId, [entry]);
    }
    for (const group of bySeat.values()) {
      const origin = group[0];
      if (!origin) continue;
      let projection: MatchPlayerProjection;
      try {
        projection = this.playerProjectionFor(origin.attachment, lifecycle);
        if (!projection.terminal) throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      } catch (error) {
        if (error instanceof MatchBattleError || error instanceof EngineBattleAdapterError) {
          for (const recipient of group) {
            this.closeMatchSocket(
              recipient.socket,
              MATCH_UNAVAILABLE_CLOSE_CODE,
              MATCH_UNAVAILABLE_CLOSE_REASON,
            );
          }
          continue;
        }
        throw error;
      }
      await this.deliverMatchProjection(
        origin.socket,
        group.map((recipient) => recipient.socket),
        projection,
        null,
      );
    }
  }

  private async handleAuthenticatedGameFrame(
    socket: WebSocket,
    expected: AuthenticatedAttachment,
    message: string | ArrayBuffer,
  ): Promise<void> {
    const current = socket.deserializeAttachment() as unknown;
    if (
      !isExactAuthenticatedAttachment(current) ||
      !this.sameAuthenticatedIdentity(current, expected) ||
      current.matchId !== this.ctx.id.name
    ) {
      this.closeMatchSocket(socket, AUTHENTICATION_CLOSE_CODE, AUTHENTICATION_CLOSE_REASON);
      return;
    }
    if (this.isSessionInvalidated(current)) {
      this.closeMatchSocket(socket, AUTHENTICATION_CLOSE_CODE, SESSION_CLOSE_REASON);
      return;
    }

    let lifecycleBefore = this.battleLifecycleRow();
    try {
      if (lifecycleBefore) this.lifecycleFromRow(lifecycleBefore);
    } catch (error) {
      if (error instanceof MatchBattleError) {
        this.closeMatchSocket(socket, MATCH_UNAVAILABLE_CLOSE_CODE, MATCH_UNAVAILABLE_CLOSE_REASON);
        return;
      }
      throw error;
    }
    const terminalOwner = this.isTerminalLifecycleOwner(lifecycleBefore, current);
    if (!this.isCurrentAssignment(current) && !terminalOwner) {
      this.closeMatchSocket(socket, AUTHENTICATION_CLOSE_CODE, SEAT_CLOSE_REASON);
      return;
    }

    let frame: ReturnType<typeof parseMatchCommandWebSocketFrame>;
    try {
      frame = parseMatchCommandWebSocketFrame(message);
    } catch (error) {
      if (!(error instanceof MatchWireFrameError)) throw error;
      this.closeMatchSocket(
        socket,
        error.code === 'MATCH_FRAME_TOO_LARGE'
          ? MATCH_FRAME_TOO_LARGE_CLOSE_CODE
          : AUTHENTICATION_CLOSE_CODE,
        error.code === 'MATCH_FRAME_TOO_LARGE'
          ? MATCH_FRAME_TOO_LARGE_CLOSE_REASON
          : MATCH_FRAME_INVALID_CLOSE_REASON,
      );
      return;
    }
    if (frame.command.matchId !== current.matchId) {
      this.closeMatchSocket(socket, AUTHENTICATION_CLOSE_CODE, MATCH_FRAME_INVALID_CLOSE_REASON);
      return;
    }

    const recipients = this.matchingSameViewerAuthenticatedSockets(current);
    let receipt: MatchCommandResult | null = null;
    if (terminalOwner) {
      let identity: MatchCommandPayloadIdentity;
      try {
        identity = await identifyMatchCommandPayload(frame.command, current.seatId);
      } catch (error) {
        if (error instanceof MatchCommandPayloadError) {
          this.closeMatchSocket(socket, AUTHENTICATION_CLOSE_CODE, MATCH_FRAME_INVALID_CLOSE_REASON);
          return;
        }
        throw error;
      }
      const known = this.battleCommands.lookup(frame.command.commandId, identity);
      if (known.state === 'replay') receipt = known.result;
      if (known.state === 'conflict') {
        receipt = this.commandIdConflictResult(frame.command, known.originalRevision);
      }
      // terminal後の未知commandは台帳を増やさず、current terminal projectionだけ返す。
    } else {
      try {
        receipt = await this.applyNpcBattleCommandExclusive({
          principal: current,
          command: frame.command,
        });
      } catch (error) {
        if (error instanceof MatchBattleError) {
          this.closeMatchSocket(
            socket,
            error.code === 'MATCH_BATTLE_INPUT_INVALID'
              ? AUTHENTICATION_CLOSE_CODE
              : MATCH_UNAVAILABLE_CLOSE_CODE,
            error.code === 'MATCH_BATTLE_INPUT_INVALID'
              ? MATCH_FRAME_INVALID_CLOSE_REASON
              : MATCH_UNAVAILABLE_CLOSE_REASON,
          );
          return;
        }
        throw error;
      }
      lifecycleBefore = this.battleLifecycleRow();
    }

    if (!lifecycleBefore) {
      this.closeMatchSocket(socket, MATCH_UNAVAILABLE_CLOSE_CODE, MATCH_UNAVAILABLE_CLOSE_REASON);
      return;
    }
    let projection: MatchPlayerProjection;
    try {
      projection = this.playerProjectionFor(current, lifecycleBefore);
    } catch (error) {
      if (error instanceof MatchBattleError || error instanceof EngineBattleAdapterError) {
        this.closeMatchSocket(socket, MATCH_UNAVAILABLE_CLOSE_CODE, MATCH_UNAVAILABLE_CLOSE_REASON);
        return;
      }
      throw error;
    }
    await this.deliverMatchProjection(socket, recipients, projection, receipt);
  }

  /** 再割当後の旧socketを即時に落とし、休止復帰後もmessageごとに正本を照合する。 */
  private closeStaleSeatConnections(
    seatId: MatchSeatId,
    currentAssignmentVersion: number,
  ): void {
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as ConnectionAttachment | null;
      if (
        attachment?.mode === 'authenticated' &&
        attachment.seatId === seatId &&
        attachment.assignmentVersion !== currentAssignmentVersion
      ) {
        socket.close(AUTHENTICATION_CLOSE_CODE, SEAT_CLOSE_REASON);
      }
    }
  }

  private isCurrentAssignment(attachment: AuthenticatedAttachment): boolean {
    const rows = this.ctx.storage.sql.exec<{ found: number }>(
      `SELECT 1 AS found
         FROM match_seat_assignment
        WHERE seat_id = ?
          AND account_id = ?
          AND session_id = ?
          AND session_version = ?
          AND assignment_version = ?
          AND coordinator_registration_id IS NOT NULL
          AND coordinator_registration_epoch_ms IS NOT NULL`,
      attachment.seatId,
      attachment.accountId,
      attachment.sessionId,
      attachment.sessionVersion,
      attachment.assignmentVersion,
    ).toArray();
    return rows.length === 1;
  }

  private async withOperationLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.operationTail;
    let release!: () => void;
    this.operationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async invalidateSessionExclusive(input: {
    sessionId: string;
    invalidatedVersion: number;
  }): Promise<{ state: 'acknowledged'; closedConnections: number }> {
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO match_session_invalidation (
           session_id, invalidated_version, invalidated_at_ms
         ) VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           invalidated_version = MAX(invalidated_version, excluded.invalidated_version),
           invalidated_at_ms = excluded.invalidated_at_ms`,
        input.sessionId,
        input.invalidatedVersion,
        now,
      );
      this.ctx.storage.sql.exec(
        `DELETE FROM match_seat_token
          WHERE session_id = ? AND session_version < ?`,
        input.sessionId,
        input.invalidatedVersion,
      );
    });

    let closedConnections = 0;
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as ConnectionAttachment | null;
      if (
        attachment &&
        attachment.mode !== 'diagnostic' &&
        attachment.sessionId === input.sessionId &&
        attachment.sessionVersion < input.invalidatedVersion
      ) {
        if (attachment.mode === 'pending' || attachment.mode === 'verifying') {
          this.ctx.storage.sql.exec(
            `DELETE FROM do_deadline WHERE deadline_key = ?`,
            pendingDeadlineKey(attachment.connectionId),
          );
        }
        socket.close(AUTHENTICATION_CLOSE_CODE, SESSION_CLOSE_REASON);
        closedConnections += 1;
      }
    }
    await this.ensureNextAlarm();
    return { state: 'acknowledged', closedConnections };
  }

  private async startNpcBattleExclusive(
    input: StartNpcBattleInput,
  ): Promise<StartNpcBattleResult> {
    const matchId = this.ctx.id.name!;
    const fixture = g1NpcBattleInput(input.seed);
    let lifecycle = this.battleLifecycleRow();
    const created = lifecycle === undefined;

    if (lifecycle) {
      if (
        lifecycle.match_id !== matchId ||
        lifecycle.seed !== input.seed ||
        !samePrincipal(lifecycle, input.principal)
      ) {
        return { state: 'conflict' };
      }
      if (
        lifecycle.lifecycle_state === 'finished' ||
        lifecycle.lifecycle_state === 'cancelled' ||
        lifecycle.lifecycle_state === 'abandoned'
      ) {
        return { state: 'conflict' };
      }
      if (lifecycle.lifecycle_state === 'active') {
        if (!this.lifecycleVersionsMatch(lifecycle, fixture.versions)) {
          return { state: 'unavailable' };
        }
        let current: BattleLifecycleRow;
        try {
          current = this.requireBattleLifecycle(input.principal, true);
        } catch (error) {
          if (
            error instanceof MatchBattleError &&
            error.code === 'MATCH_BATTLE_ACCESS_DENIED'
          ) {
            return { state: 'conflict' };
          }
          throw error;
        }
        if (
          !this.battleRuntime ||
          !this.battleProjectionCheckpoint ||
          this.battleRevision === null
        ) {
          return { state: 'unavailable' };
        }
        if (this.battleRuntime.commandRevision() !== this.battleRevision) {
          throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
        }
        const finished = this.battleRuntime.result();
        if (finished) {
          await this.persistBattleTerminal(current, this.finishedTerminalResult(finished));
          return { state: 'conflict' };
        }
        return { state: 'ready', created: false };
      }
      if (!this.lifecycleVersionsMatch(lifecycle, fixture.versions)) {
        return { state: 'unavailable' };
      }
    } else {
      const now = Date.now();
      this.ctx.storage.sql.exec(
        `INSERT INTO match_battle_lifecycle (
           lifecycle_key, match_id, lifecycle_state, account_id, session_id,
           session_version, seat_id, assignment_version, seed, adapter_version,
           engine_version, content_version, format_version_id, npc_policy_id,
           started_at_ms
         ) VALUES (1, ?, 'provisioning', ?, ?, ?, 'player-1', NULL, ?, ?, ?, ?, ?, ?, ?)`,
        matchId,
        input.principal.accountId,
        input.principal.sessionId,
        input.principal.sessionVersion,
        input.seed,
        fixture.versions.adapterVersion,
        fixture.versions.engineVersion,
        fixture.versions.contentVersion,
        fixture.versions.formatVersionId,
        fixture.versions.npcPolicyId,
        now,
      );
      lifecycle = this.battleLifecycleRow();
      if (!lifecycle) throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }

    let runtime: EngineBattleAdapter;
    try {
      runtime = EngineBattleAdapter.create(fixture);
    } catch {
      return { state: 'unavailable' };
    }

    const assignment = await this.assignSeatExclusive({
      ...input.principal,
      seatId: 'player-1',
    });
    if (assignment.state !== 'assigned') return { state: 'conflict' };

    const installed = this.ctx.storage.sql.exec<AssignmentReferenceRow>(
      `SELECT seat_id, account_id, session_id, session_version, assignment_version,
              coordinator_registration_id, coordinator_registration_epoch_ms
         FROM match_seat_assignment`,
    ).toArray();
    if (
      installed.length !== 1 ||
      installed[0]!.seat_id !== 'player-1' ||
      installed[0]!.account_id !== input.principal.accountId ||
      installed[0]!.session_id !== input.principal.sessionId ||
      installed[0]!.session_version !== input.principal.sessionVersion ||
      installed[0]!.assignment_version !== assignment.assignmentVersion
    ) {
      return { state: 'conflict' };
    }

    const initialRevision = parseMatchRevision(0);
    if (initialRevision === null || runtime.commandRevision() !== initialRevision) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }
    const immediateResult = runtime.result();
    const snapshot = runtime.authoritativeSnapshot();
    const headerJson = encodePersistedJson(snapshot.header, MAX_PERSISTED_HEADER_BYTES);
    const initialBattleCardsJson = encodePersistedJson(
      snapshot.initialBattleCards,
      MAX_PERSISTED_INITIAL_CARDS_BYTES,
    );
    const initialEventJson = snapshot.initialEvents.map((event) =>
      encodePersistedJson(event, MAX_PERSISTED_EVENT_BYTES));
    const preparedRuntime = this.prepareBattleRuntimePersistence(
      runtime,
      snapshot.steps,
      null,
      initialRevision,
      initialEventJson.length,
    );
    const initialBytes =
      jsonBytes(headerJson) +
      jsonBytes(initialBattleCardsJson) +
      initialEventJson.reduce((sum, encoded) => sum + jsonBytes(encoded), 0) +
      preparedRuntime.encodedBytes;
    if (
      initialEventJson.length > MAX_PERSISTED_BATTLE_EVENTS ||
      !IDENTITY_HASH_PATTERN.test(snapshot.initialIdentityHash) ||
      initialBytes > MAX_PERSISTED_BATTLE_HISTORY_BYTES
    ) {
      throw new MatchBattleError('MATCH_COMMAND_CAPACITY_EXCEEDED');
    }
    const terminal = immediateResult
      ? this.prepareBattleTerminal(lifecycle, this.finishedTerminalResult(immediateResult))
      : null;
    const persistedAtEpochMs = Math.max(Date.now(), lifecycle.started_at_ms);
    await this.ctx.storage.transaction(async (transaction) => {
      this.ctx.storage.sql.exec(
        `INSERT INTO match_battle_manifest (
           manifest_key, match_id, schema_version, header_json,
           initial_battle_cards_json, initial_identity_hash, initial_event_count,
           created_at_ms
         ) VALUES (1, ?, ?, ?, ?, ?, ?, ?)`,
        matchId,
        BATTLE_PERSISTENCE_VERSION,
        headerJson,
        initialBattleCardsJson,
        snapshot.initialIdentityHash,
        initialEventJson.length,
        persistedAtEpochMs,
      );
      for (const [sequence, eventJson] of initialEventJson.entries()) {
        this.ctx.storage.sql.exec(
          `INSERT INTO match_battle_event (
             event_sequence, step_sequence, ordinal, event_json
           ) VALUES (?, -1, ?, ?)`,
          sequence,
          sequence,
          eventJson,
        );
      }
      this.writePreparedBattleSteps(preparedRuntime.steps);
      this.ctx.storage.sql.exec(
        `INSERT INTO match_battle_state (
           state_key, match_id, revision, step_count, event_count, command_count,
           rejection_count, state_json, battle_cards_json, current_state_hash,
           current_identity_hash, updated_at_ms
         ) VALUES (1, ?, 0, ?, ?, 0, 0, ?, ?, ?, ?, ?)`,
        matchId,
        snapshot.steps.length,
        preparedRuntime.nextEventCount,
        preparedRuntime.stateJson,
        preparedRuntime.battleCardsJson,
        snapshot.currentStateHash,
        snapshot.currentIdentityHash,
        persistedAtEpochMs,
      );
      if (terminal) {
        this.writeBattleTerminal(terminal);
        await this.ensureNextAlarmInTransaction(transaction);
      } else {
        const activated = this.ctx.storage.sql.exec<{ lifecycle_state: string }>(
          `UPDATE match_battle_lifecycle
              SET lifecycle_state = 'active', assignment_version = ?,
                  persistence_version = ?
            WHERE lifecycle_key = 1 AND lifecycle_state = 'provisioning'
              AND match_id = ? AND account_id = ? AND session_id = ?
              AND session_version = ? AND seed = ?
            RETURNING lifecycle_state`,
          assignment.assignmentVersion,
          BATTLE_PERSISTENCE_VERSION,
          matchId,
          input.principal.accountId,
          input.principal.sessionId,
          input.principal.sessionVersion,
          input.seed,
        ).toArray();
        if (activated.length !== 1) {
          throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
        }
      }
    });
    await this.runBattleCommandCutpoint(
      () => this.afterBattleActivationCommit(),
      'MATCH_BATTLE_POST_ACTIVATION_COMMIT_FAILED',
    );
    this.battleRuntime = terminal ? null : runtime;
    this.battleProjectionCheckpoint = structuredClone(preparedRuntime.checkpoint);
    this.battleRevision = initialRevision;
    this.battleSteps = structuredClone(snapshot.steps);
    this.battleCommands.clear();
    return { state: 'ready', created };
  }

  /**
   * OLG-301: PvP版のstartNpcBattleExclusive。「予約→SQLite初期化→エンジン起動」の形は
   * 踏襲しつつ、pumpNpcIntoAuthoritativeStateを経由しない
   * EngineBattleAdapter.createPvp（両者とも実コマンド待ち）で起動する。
   * NPC専用のstartNpcBattleExclusiveは無改修のまま残し、これは別メソッドとして追加する。
   */
  private async startPvpBattleExclusive(
    input: StartPvpBattleInput,
  ): Promise<StartPvpBattleResult> {
    const matchId = this.ctx.id.name!;
    const versions = currentEngineBattleVersions();
    const pvpInput: CreatePvpBattleInput = { seed: input.seed, versions, decks: input.decks };
    let lifecycle = this.battleLifecycleRow();
    const created = lifecycle === undefined;

    if (lifecycle) {
      if (
        lifecycle.match_id !== matchId ||
        lifecycle.match_kind !== 'pvp' ||
        lifecycle.seed !== input.seed ||
        lifecycle.rated !== (input.rated ? 1 : 0) ||
        !samePrincipal(lifecycle, input.player1, 'player-1') ||
        !samePrincipal(lifecycle, input.player2, 'player-2')
      ) {
        return { state: 'conflict' };
      }
      if (
        lifecycle.lifecycle_state === 'finished' ||
        lifecycle.lifecycle_state === 'cancelled' ||
        lifecycle.lifecycle_state === 'abandoned'
      ) {
        return { state: 'conflict' };
      }
      if (lifecycle.lifecycle_state === 'active') {
        if (!this.lifecycleVersionsMatch(lifecycle, versions)) {
          return { state: 'unavailable' };
        }
        let current: BattleLifecycleRow;
        try {
          current = this.requireBattleLifecycle(input.player1, true, 'player-1');
        } catch (error) {
          if (
            error instanceof MatchBattleError &&
            error.code === 'MATCH_BATTLE_ACCESS_DENIED'
          ) {
            return { state: 'conflict' };
          }
          throw error;
        }
        if (
          !this.battleRuntime ||
          !this.battleProjectionCheckpoint ||
          this.battleRevision === null
        ) {
          return { state: 'unavailable' };
        }
        if (this.battleRuntime.commandRevision() !== this.battleRevision) {
          throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
        }
        const finished = this.battleRuntime.result();
        if (finished) {
          await this.persistBattleTerminal(current, this.finishedTerminalResult(finished));
          return { state: 'conflict' };
        }
        return { state: 'ready', created: false };
      }
      if (!this.lifecycleVersionsMatch(lifecycle, versions)) {
        return { state: 'unavailable' };
      }
    } else {
      const now = Date.now();
      this.ctx.storage.sql.exec(
        `INSERT INTO match_battle_lifecycle (
           lifecycle_key, match_id, lifecycle_state, match_kind, account_id, session_id,
           session_version, seat_id, assignment_version,
           account_id_p2, session_id_p2, session_version_p2, assignment_version_p2, rated,
           seed, adapter_version, engine_version, content_version, format_version_id,
           npc_policy_id, started_at_ms
         ) VALUES (1, ?, 'provisioning', 'pvp', ?, ?, ?, 'player-1', NULL, ?, ?, ?, NULL, ?,
                   ?, ?, ?, ?, ?, ?, ?)`,
        matchId,
        input.player1.accountId,
        input.player1.sessionId,
        input.player1.sessionVersion,
        input.player2.accountId,
        input.player2.sessionId,
        input.player2.sessionVersion,
        input.rated ? 1 : 0,
        input.seed,
        versions.adapterVersion,
        versions.engineVersion,
        versions.contentVersion,
        versions.formatVersionId,
        versions.npcPolicyId,
        now,
      );
      lifecycle = this.battleLifecycleRow();
      if (!lifecycle) throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }

    let runtime: EngineBattleAdapter;
    try {
      runtime = EngineBattleAdapter.createPvp(pvpInput);
    } catch {
      return { state: 'unavailable' };
    }

    const assignment1 = await this.assignSeatExclusive({
      ...input.player1,
      seatId: 'player-1',
    });
    if (assignment1.state !== 'assigned') return { state: 'conflict' };
    const assignment2 = await this.assignSeatExclusive({
      ...input.player2,
      seatId: 'player-2',
    });
    if (assignment2.state !== 'assigned') return { state: 'conflict' };

    const installed = this.ctx.storage.sql.exec<AssignmentReferenceRow>(
      `SELECT seat_id, account_id, session_id, session_version, assignment_version,
              coordinator_registration_id, coordinator_registration_epoch_ms
         FROM match_seat_assignment ORDER BY seat_id`,
    ).toArray();
    const installedP1 = installed.find((row) => row.seat_id === 'player-1');
    const installedP2 = installed.find((row) => row.seat_id === 'player-2');
    if (
      installed.length !== 2 ||
      !installedP1 ||
      installedP1.account_id !== input.player1.accountId ||
      installedP1.session_id !== input.player1.sessionId ||
      installedP1.session_version !== input.player1.sessionVersion ||
      installedP1.assignment_version !== assignment1.assignmentVersion ||
      !installedP2 ||
      installedP2.account_id !== input.player2.accountId ||
      installedP2.session_id !== input.player2.sessionId ||
      installedP2.session_version !== input.player2.sessionVersion ||
      installedP2.assignment_version !== assignment2.assignmentVersion
    ) {
      return { state: 'conflict' };
    }

    const initialRevision = parseMatchRevision(0);
    if (initialRevision === null || runtime.commandRevision() !== initialRevision) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }
    const immediateResult = runtime.result();
    const snapshot = runtime.authoritativeSnapshot();
    const headerJson = encodePersistedJson(snapshot.header, MAX_PERSISTED_HEADER_BYTES);
    const initialBattleCardsJson = encodePersistedJson(
      snapshot.initialBattleCards,
      MAX_PERSISTED_INITIAL_CARDS_BYTES,
    );
    const initialEventJson = snapshot.initialEvents.map((event) =>
      encodePersistedJson(event, MAX_PERSISTED_EVENT_BYTES));
    const preparedRuntime = this.prepareBattleRuntimePersistence(
      runtime,
      snapshot.steps,
      null,
      initialRevision,
      initialEventJson.length,
    );
    const initialBytes =
      jsonBytes(headerJson) +
      jsonBytes(initialBattleCardsJson) +
      initialEventJson.reduce((sum, encoded) => sum + jsonBytes(encoded), 0) +
      preparedRuntime.encodedBytes;
    if (
      initialEventJson.length > MAX_PERSISTED_BATTLE_EVENTS ||
      !IDENTITY_HASH_PATTERN.test(snapshot.initialIdentityHash) ||
      initialBytes > MAX_PERSISTED_BATTLE_HISTORY_BYTES
    ) {
      throw new MatchBattleError('MATCH_COMMAND_CAPACITY_EXCEEDED');
    }
    const terminal = immediateResult
      ? this.prepareBattleTerminal(lifecycle, this.finishedTerminalResult(immediateResult))
      : null;
    const persistedAtEpochMs = Math.max(Date.now(), lifecycle.started_at_ms);
    await this.ctx.storage.transaction(async (transaction) => {
      this.ctx.storage.sql.exec(
        `INSERT INTO match_battle_manifest (
           manifest_key, match_id, schema_version, header_json,
           initial_battle_cards_json, initial_identity_hash, initial_event_count,
           created_at_ms
         ) VALUES (1, ?, ?, ?, ?, ?, ?, ?)`,
        matchId,
        BATTLE_PERSISTENCE_VERSION,
        headerJson,
        initialBattleCardsJson,
        snapshot.initialIdentityHash,
        initialEventJson.length,
        persistedAtEpochMs,
      );
      for (const [sequence, eventJson] of initialEventJson.entries()) {
        this.ctx.storage.sql.exec(
          `INSERT INTO match_battle_event (
             event_sequence, step_sequence, ordinal, event_json
           ) VALUES (?, -1, ?, ?)`,
          sequence,
          sequence,
          eventJson,
        );
      }
      this.writePreparedBattleSteps(preparedRuntime.steps);
      this.ctx.storage.sql.exec(
        `INSERT INTO match_battle_state (
           state_key, match_id, revision, step_count, event_count, command_count,
           rejection_count, state_json, battle_cards_json, current_state_hash,
           current_identity_hash, updated_at_ms
         ) VALUES (1, ?, 0, ?, ?, 0, 0, ?, ?, ?, ?, ?)`,
        matchId,
        snapshot.steps.length,
        preparedRuntime.nextEventCount,
        preparedRuntime.stateJson,
        preparedRuntime.battleCardsJson,
        snapshot.currentStateHash,
        snapshot.currentIdentityHash,
        persistedAtEpochMs,
      );
      if (terminal) {
        this.writeBattleTerminal(terminal);
        await this.ensureNextAlarmInTransaction(transaction);
      } else {
        const activated = this.ctx.storage.sql.exec<{ lifecycle_state: string }>(
          `UPDATE match_battle_lifecycle
              SET lifecycle_state = 'active', assignment_version = ?,
                  assignment_version_p2 = ?, persistence_version = ?
            WHERE lifecycle_key = 1 AND lifecycle_state = 'provisioning'
              AND match_id = ? AND match_kind = 'pvp'
              AND account_id = ? AND session_id = ? AND session_version = ?
              AND account_id_p2 = ? AND session_id_p2 = ? AND session_version_p2 = ?
              AND seed = ?
            RETURNING lifecycle_state`,
          assignment1.assignmentVersion,
          assignment2.assignmentVersion,
          BATTLE_PERSISTENCE_VERSION,
          matchId,
          input.player1.accountId,
          input.player1.sessionId,
          input.player1.sessionVersion,
          input.player2.accountId,
          input.player2.sessionId,
          input.player2.sessionVersion,
          input.seed,
        ).toArray();
        if (activated.length !== 1) {
          throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
        }
        // OLG-303: 標準プリセット固定で最初の意思決定者へpvp-clockを起動する
        // （ルーム「ゆっくり」preset選択UIはStep G待ちで未実装）。
        this.schedulePvpDecision(
          createPvpClockState(DEFAULT_PVP_CLOCK_PRESET),
          runtime.status(),
          persistedAtEpochMs,
        );
        await this.ensureNextAlarmInTransaction(transaction);
      }
    });
    await this.runBattleCommandCutpoint(
      () => this.afterBattleActivationCommit(),
      'MATCH_BATTLE_POST_ACTIVATION_COMMIT_FAILED',
    );
    this.battleRuntime = terminal ? null : runtime;
    this.battleProjectionCheckpoint = structuredClone(preparedRuntime.checkpoint);
    this.battleRevision = initialRevision;
    this.battleSteps = structuredClone(snapshot.steps);
    this.battleCommands.clear();
    return { state: 'ready', created };
  }

  private battlePersistenceCounts(): BattlePersistenceCounts {
    return this.ctx.storage.sql.exec<BattlePersistenceCounts>(
      `SELECT
         (SELECT COUNT(*) FROM match_battle_manifest) AS manifests,
         (SELECT COUNT(*) FROM match_battle_state) AS states,
         (SELECT COUNT(*) FROM match_battle_command) AS commands,
         (SELECT COUNT(*) FROM match_battle_step) AS steps,
         (SELECT COUNT(*) FROM match_battle_event) AS events`,
    ).one();
  }

  /** 大きなJSON rowをmaterializeする前にSQLite側で総byte数をfail closed判定する。 */
  private battlePersistenceStoredBytes(): number {
    return this.ctx.storage.sql.exec<{ byte_count: number }>(
      `SELECT
         COALESCE((SELECT SUM(length(CAST(header_json AS BLOB)) +
                              length(CAST(initial_battle_cards_json AS BLOB)))
                     FROM match_battle_manifest), 0) +
         COALESCE((SELECT SUM(length(CAST(state_json AS BLOB)) +
                              length(CAST(battle_cards_json AS BLOB)))
                     FROM match_battle_state), 0) +
         COALESCE((SELECT SUM(length(CAST(canonical_payload AS BLOB)) +
                              length(CAST(receipt_json AS BLOB)))
                     FROM match_battle_command), 0) +
         COALESCE((SELECT SUM(length(CAST(step_json AS BLOB)))
                     FROM match_battle_step), 0) +
         COALESCE((SELECT SUM(length(CAST(event_json AS BLOB)))
                     FROM match_battle_event), 0) AS byte_count`,
    ).one().byte_count;
  }

  /** constructorのinput gate内でだけ呼び、全decode成功後にmemoryへinstallする。 */
  private async hydrateBattlePersistence(): Promise<void> {
    try {
      await this.hydrateBattlePersistenceExact();
    } catch {
      // constructor input gate専用reason。通常operationのSTATE_INVALIDと分け、
      // testの意図したDO resetだけをexactに観測できるようにする。
      throw new MatchBattleError('MATCH_BATTLE_PERSISTENCE_INVALID');
    }
  }

  private async hydrateBattlePersistenceExact(): Promise<void> {
    this.battleRuntime = null;
    this.battleProjectionCheckpoint = null;
    this.battleRevision = null;
    this.battleSteps = [];
    this.battleCommands.clear();
    const lifecycle = this.battleLifecycleRow();
    const counts = this.battlePersistenceCounts();
    const assignments = this.ctx.storage.sql.exec<AssignmentReferenceRow>(
      `SELECT seat_id, account_id, session_id, session_version, assignment_version,
              coordinator_registration_id, coordinator_registration_epoch_ms
         FROM match_seat_assignment ORDER BY seat_id`,
    ).toArray();
    const terminalReleases = this.ctx.storage.sql.exec<TerminalReleaseRow>(
      `SELECT registration_id, registration_epoch_ms, seat_id, account_id,
              session_id, session_version, match_id, seed, release_phase, retry_attempt
         FROM match_terminal_release ORDER BY seat_id`,
    ).toArray();
    const terminalDeadlines = this.ctx.storage.sql.exec<{
      deadline_key: string;
      due_at_ms: number;
    }>(
      `SELECT deadline_key, due_at_ms FROM do_deadline
        WHERE deadline_kind = ? ORDER BY deadline_key`,
      TERMINAL_RELEASE_DEADLINE_KIND,
    ).toArray();
    const totalPersistenceRows =
      counts.manifests + counts.states + counts.commands + counts.steps + counts.events;
    if (!lifecycle) {
      if (
        totalPersistenceRows !== 0 ||
        terminalReleases.length !== 0 ||
        terminalDeadlines.length !== 0
      ) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      return;
    }
    this.lifecycleFromRow(lifecycle);
    // OLG-301: match_kind==='pvp'は最大2件（player-1/player-2）のterminal releaseが並存しうる。
    // NPC戦（既定）は従来通り最大1件のまま無改修。
    const isPvpLifecycle = lifecycle.match_kind === 'pvp';
    const maxTerminalReleases = isPvpLifecycle ? 2 : 1;
    if (
      terminalReleases.length > maxTerminalReleases ||
      terminalDeadlines.length !== terminalReleases.length
    ) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }
    const terminalDeadlineKeys = new Set(
      terminalDeadlines.map((deadline) => {
        if (!positiveInteger(deadline.due_at_ms)) {
          throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
        }
        return deadline.deadline_key;
      }),
    );
    for (const release of terminalReleases) {
      this.validateTerminalRelease(release);
      const isPlayer2Release = isPvpLifecycle && release.seat_id === 'player-2';
      if (
        (release.seat_id !== 'player-1' && !isPlayer2Release) ||
        (isPlayer2Release
          ? release.account_id !== lifecycle.account_id_p2 ||
            release.session_id !== lifecycle.session_id_p2 ||
            release.session_version !== lifecycle.session_version_p2
          : release.account_id !== lifecycle.account_id ||
            release.session_id !== lifecycle.session_id ||
            release.session_version !== lifecycle.session_version) ||
        release.match_id !== lifecycle.match_id ||
        release.seed !== lifecycle.seed ||
        !terminalDeadlineKeys.has(terminalReleaseDeadlineKey(release.registration_id))
      ) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
    }

    const runtimeLessCancellation =
      lifecycle.lifecycle_state === 'cancelled' &&
      lifecycle.turns === null &&
      lifecycle.final_state_hash === null &&
      lifecycle.applied_actions === null;
    if (lifecycle.lifecycle_state === 'provisioning') {
      if (
        totalPersistenceRows !== 0 ||
        lifecycle.persistence_version !== null ||
        terminalReleases.length !== 0
      ) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      return;
    }
    if (runtimeLessCancellation) {
      if (totalPersistenceRows !== 0 || lifecycle.persistence_version !== null) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      if (assignments.length !== 0) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      return;
    }
    if (
      (lifecycle.lifecycle_state === 'active' && terminalReleases.length !== 0) ||
      (lifecycle.lifecycle_state !== 'active' && assignments.length !== 0)
    ) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }
    if (
      lifecycle.persistence_version !== BATTLE_PERSISTENCE_VERSION ||
      counts.manifests !== 1 ||
      counts.states !== 1 ||
      counts.steps > MAX_PERSISTED_BATTLE_STEPS ||
      counts.events > MAX_PERSISTED_BATTLE_EVENTS ||
      counts.commands > MAX_MATCH_COMMAND_RECORDS
    ) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }
    const storedBytes = this.battlePersistenceStoredBytes();
    if (
      !Number.isSafeInteger(storedBytes) ||
      storedBytes < 1 ||
      storedBytes > MAX_PERSISTED_BATTLE_HISTORY_BYTES
    ) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }

    const manifest = this.ctx.storage.sql.exec<BattleManifestRow>(
      `SELECT match_id, schema_version, header_json, initial_battle_cards_json,
              initial_identity_hash, initial_event_count, created_at_ms
         FROM match_battle_manifest WHERE manifest_key = 1`,
    ).one();
    const storedState = this.ctx.storage.sql.exec<BattleStateRow>(
      `SELECT match_id, revision, step_count, event_count, command_count,
              rejection_count, state_json, battle_cards_json, current_state_hash,
              current_identity_hash, updated_at_ms
         FROM match_battle_state WHERE state_key = 1`,
    ).one();
    const commandRows = this.ctx.storage.sql.exec<BattleCommandRow>(
      `SELECT record_sequence, command_id, match_id, seat_id, expected_revision,
              canonical_payload, payload_digest, result_state, result_revision,
              receipt_json, terminal_flag, created_at_ms
         FROM match_battle_command ORDER BY record_sequence`,
    ).toArray();
    const stepRows = this.ctx.storage.sql.exec<BattleStepRow>(
      `SELECT step_sequence, command_id, command_revision, player, source, step_json,
              state_hash, identity_hash, event_start_sequence, event_count
         FROM match_battle_step ORDER BY step_sequence`,
    ).toArray();
    const eventRows = this.ctx.storage.sql.exec<BattleEventRow>(
      `SELECT event_sequence, step_sequence, ordinal, event_json
         FROM match_battle_event ORDER BY event_sequence`,
    ).toArray();

    if (
      manifest.match_id !== lifecycle.match_id ||
      manifest.match_id !== this.ctx.id.name ||
      manifest.schema_version !== BATTLE_PERSISTENCE_VERSION ||
      !positiveInteger(manifest.created_at_ms) ||
      manifest.created_at_ms < lifecycle.started_at_ms ||
      !nonNegativeInteger(manifest.initial_event_count) ||
      manifest.initial_event_count > eventRows.length ||
      !IDENTITY_HASH_PATTERN.test(manifest.initial_identity_hash) ||
      storedState.match_id !== manifest.match_id ||
      storedState.step_count !== stepRows.length ||
      storedState.event_count !== eventRows.length ||
      storedState.command_count !== commandRows.length ||
      !nonNegativeInteger(storedState.rejection_count) ||
      storedState.rejection_count > MAX_MATCH_COMMAND_REJECTION_RECORDS ||
      !positiveInteger(storedState.updated_at_ms) ||
      storedState.updated_at_ms < manifest.created_at_ms ||
      !STATE_HASH_PATTERN.test(storedState.current_state_hash) ||
      !IDENTITY_HASH_PATTERN.test(storedState.current_identity_hash)
    ) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }
    const revision = parseMatchRevision(storedState.revision);
    if (revision === null) throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');

    const header = decodePersistedJson(manifest.header_json, MAX_PERSISTED_HEADER_BYTES);
    const initialBattleCards = decodePersistedJson(
      manifest.initial_battle_cards_json,
      MAX_PERSISTED_INITIAL_CARDS_BYTES,
    );
    const currentState = decodePersistedJson(storedState.state_json, MAX_PERSISTED_STATE_BYTES);
    const currentBattleCards = decodePersistedJson(
      storedState.battle_cards_json,
      MAX_PERSISTED_BATTLE_CARDS_BYTES,
    );
    let historyBytes =
      jsonBytes(manifest.header_json) +
      jsonBytes(manifest.initial_battle_cards_json) +
      jsonBytes(storedState.state_json) +
      jsonBytes(storedState.battle_cards_json);

    const decodedEvents: unknown[] = [];
    for (const [sequence, row] of eventRows.entries()) {
      if (
        row.event_sequence !== sequence ||
        !Number.isSafeInteger(row.step_sequence) ||
        row.step_sequence < -1 ||
        !nonNegativeInteger(row.ordinal)
      ) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      historyBytes += jsonBytes(row.event_json);
      decodedEvents.push(decodePersistedJson(row.event_json, MAX_PERSISTED_EVENT_BYTES));
    }
    for (let sequence = 0; sequence < manifest.initial_event_count; sequence += 1) {
      const row = eventRows[sequence];
      if (!row || row.step_sequence !== -1 || row.ordinal !== sequence) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
    }
    if (eventRows[manifest.initial_event_count]?.step_sequence === -1) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }

    const restoredSteps: AppliedBattleStep[] = [];
    const stepCommandIds: Array<MatchCommandId | null> = [];
    let eventCursor = manifest.initial_event_count;
    let humanRevision = 0;
    for (const [sequence, row] of stepRows.entries()) {
      const commandRevision = parseMatchRevision(row.command_revision);
      const commandId = row.command_id === null ? null : parseMatchCommandId(row.command_id);
      if (
        row.step_sequence !== sequence ||
        commandRevision === null ||
        (row.command_id !== null && !commandId) ||
        (row.player !== HUMAN_PLAYER && row.player !== NPC_PLAYER) ||
        (row.source !== 'human' && row.source !== 'npc') ||
        !STATE_HASH_PATTERN.test(row.state_hash) ||
        !IDENTITY_HASH_PATTERN.test(row.identity_hash) ||
        row.event_start_sequence !== eventCursor ||
        !nonNegativeInteger(row.event_count) ||
        eventCursor + row.event_count > eventRows.length
      ) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      const decodedStep = decodePersistedJson(row.step_json, MAX_PERSISTED_STEP_BYTES);
      historyBytes += jsonBytes(row.step_json);
      if (
        !plainObject(decodedStep) ||
        !hasExactKeys(decodedStep, [
          'sequence',
          'player',
          'source',
          'action',
          'stateHash',
          'identityHash',
        ]) ||
        decodedStep.sequence !== sequence ||
        decodedStep.player !== row.player ||
        decodedStep.source !== row.source ||
        decodedStep.stateHash !== row.state_hash ||
        decodedStep.identityHash !== row.identity_hash
      ) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      if (row.source === 'human') {
        humanRevision += 1;
        if (
          row.player !== HUMAN_PLAYER ||
          commandId === null ||
          commandRevision !== humanRevision
        ) {
          throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
        }
      } else if (
        row.player !== NPC_PLAYER ||
        commandRevision !== humanRevision ||
        (humanRevision === 0 ? commandId !== null : commandId === null)
      ) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      const events: unknown[] = [];
      for (let ordinal = 0; ordinal < row.event_count; ordinal += 1) {
        const eventRow = eventRows[eventCursor + ordinal];
        if (
          !eventRow ||
          eventRow.step_sequence !== sequence ||
          eventRow.ordinal !== ordinal
        ) {
          throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
        }
        events.push(decodedEvents[eventCursor + ordinal]);
      }
      eventCursor += row.event_count;
      restoredSteps.push({
        ...(decodedStep as unknown as PersistedBattleStepValue),
        events,
      } as AppliedBattleStep);
      stepCommandIds.push(commandId);
    }
    if (
      eventCursor !== eventRows.length ||
      humanRevision !== revision ||
      historyBytes > MAX_PERSISTED_BATTLE_HISTORY_BYTES
    ) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }

    let runtime: EngineBattleAdapter;
    try {
      runtime = EngineBattleAdapter.restoreFromHistory({
        header,
        initialBattleCards,
        initialIdentityHash: manifest.initial_identity_hash,
        steps: restoredSteps,
      });
    } catch {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }
    const restored = runtime.authoritativeSnapshot();
    if (
      restored.header.seed !== lifecycle.seed ||
      !this.lifecycleVersionsMatch(lifecycle, restored.header) ||
      canonicalBattlePersistenceJson(restored.initialEvents) !==
        canonicalBattlePersistenceJson(decodedEvents.slice(0, manifest.initial_event_count)) ||
      canonicalBattlePersistenceJson(restored.state) !==
        canonicalBattlePersistenceJson(currentState) ||
      canonicalBattlePersistenceJson(restored.battleCards) !==
        canonicalBattlePersistenceJson(currentBattleCards) ||
      restored.steps.length !== storedState.step_count ||
      restored.currentStateHash !== storedState.current_state_hash ||
      restored.currentIdentityHash !== storedState.current_identity_hash ||
      restored.state.eventSeq !== storedState.event_count ||
      runtime.commandRevision() !== revision
    ) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }

    const hydratedCommands: Array<{
      commandId: MatchCommandId;
      identity: MatchCommandPayloadIdentity;
      result: StoredMatchCommandResult;
    }> = [];
    const acceptedCommands = new Map<number, MatchCommandId>();
    const trialLedger = new MatchCommandLedger<StoredMatchCommandResult>();
    let acceptedRevision = 0;
    let rejectedCount = 0;
    let terminalCommandCount = 0;
    for (const [sequence, row] of commandRows.entries()) {
      const commandId = parseMatchCommandId(row.command_id);
      const expectedRevision = parseMatchRevision(row.expected_revision);
      const resultRevision = parseMatchRevision(row.result_revision);
      const receiptValue = decodePersistedJson(row.receipt_json, MAX_PERSISTED_RECEIPT_BYTES);
      const receipt = parseMatchCommandResult(receiptValue);
      if (
        row.record_sequence !== sequence ||
        !commandId ||
        expectedRevision === null ||
        resultRevision === null ||
        row.match_id !== lifecycle.match_id ||
        // OLG-301: match_kind==='pvp'の行はplayer-2発のcommand行も許す。NPC戦は従来通り
        // player-1固定のまま無改修。
        (row.seat_id !== 'player-1' && !(isPvpLifecycle && row.seat_id === 'player-2')) ||
        !positiveInteger(row.created_at_ms) ||
        (row.result_state !== 'accepted' && row.result_state !== 'rejected') ||
        (row.terminal_flag !== 0 && row.terminal_flag !== 1) ||
        !receipt
      ) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      if (
        !isStoredMatchCommandResult(receipt) ||
        receipt.matchId !== row.match_id ||
        receipt.commandId !== commandId ||
        receipt.state !== row.result_state ||
        receipt.revision !== resultRevision
      ) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      historyBytes +=
        jsonBytes(row.canonical_payload) +
        jsonBytes(row.receipt_json);
      if (historyBytes > MAX_PERSISTED_BATTLE_HISTORY_BYTES) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      const identity = await validateStoredMatchCommandPayloadIdentity({
        commandId,
        matchId: row.match_id,
        seatId: row.seat_id,
        expectedRevision,
        canonicalPayload: row.canonical_payload,
        payloadDigest: row.payload_digest,
      });
      if (receipt.state === 'accepted') {
        acceptedRevision += 1;
        if (
          receipt.baseRevision !== acceptedRevision - 1 ||
          receipt.revision !== acceptedRevision ||
          expectedRevision !== receipt.baseRevision
        ) {
          throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
        }
        acceptedCommands.set(acceptedRevision, commandId);
      } else {
        rejectedCount += 1;
        if (
          receipt.revision !== acceptedRevision ||
          (receipt.errorCode === 'MATCH_REVISION_MISMATCH' &&
            ((receipt.relation === 'stale' && expectedRevision >= acceptedRevision) ||
              (receipt.relation === 'ahead' && expectedRevision <= acceptedRevision))) ||
          (receipt.errorCode !== 'MATCH_REVISION_MISMATCH' &&
            expectedRevision !== acceptedRevision)
        ) {
          throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
        }
      }
      if (row.terminal_flag === 1) {
        terminalCommandCount += 1;
        if (receipt.state !== 'accepted' || receipt.revision !== storedState.revision) {
          throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
        }
      }
      trialLedger.remember(commandId, identity, receipt);
      hydratedCommands.push({ commandId, identity, result: receipt });
    }
    if (
      acceptedRevision !== revision ||
      rejectedCount !== storedState.rejection_count ||
      trialLedger.size !== storedState.command_count ||
      terminalCommandCount > 1
    ) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }
    for (const [sequence, row] of stepRows.entries()) {
      if (row.command_revision === 0) continue;
      if (stepCommandIds[sequence] !== acceptedCommands.get(row.command_revision)) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
    }

    const runtimeResult = runtime.result();
    const runtimeStatus = runtime.status();
    if (lifecycle.lifecycle_state === 'active') {
      // OLG-301: match_kind==='pvp'はplayer-1/player-2両方のseat assignmentが揃っている
      // ことを要求する。NPC戦（既定）は従来通りplayer-1 1件だけの検査のまま無改修。
      const assignment = assignments.find((a) => a.seat_id === 'player-1');
      const assignmentP2 = isPvpLifecycle
        ? assignments.find((a) => a.seat_id === 'player-2')
        : undefined;
      if (
        assignments.length !== (isPvpLifecycle ? 2 : 1) ||
        !assignment ||
        assignment.seat_id !== 'player-1' ||
        assignment.account_id !== lifecycle.account_id ||
        assignment.session_id !== lifecycle.session_id ||
        assignment.session_version !== lifecycle.session_version ||
        assignment.assignment_version !== lifecycle.assignment_version ||
        typeof assignment.coordinator_registration_id !== 'string' ||
        !UUID_PATTERN.test(assignment.coordinator_registration_id) ||
        !positiveInteger(assignment.coordinator_registration_epoch_ms) ||
        (isPvpLifecycle &&
          (!assignmentP2 ||
            assignmentP2.account_id !== lifecycle.account_id_p2 ||
            assignmentP2.session_id !== lifecycle.session_id_p2 ||
            assignmentP2.session_version !== lifecycle.session_version_p2 ||
            assignmentP2.assignment_version !== lifecycle.assignment_version_p2 ||
            typeof assignmentP2.coordinator_registration_id !== 'string' ||
            !UUID_PATTERN.test(assignmentP2.coordinator_registration_id) ||
            !positiveInteger(assignmentP2.coordinator_registration_epoch_ms))) ||
        runtimeResult !== null ||
        terminalCommandCount !== 0
      ) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
    } else {
      if (assignments.length !== 0) throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      const terminal = this.lifecycleFromRow(lifecycle).terminalResult;
      if (!terminal) throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      if (terminal.kind === 'finished') {
        if (
          !runtimeResult ||
          runtimeResult.winner !== terminal.winner ||
          runtimeResult.endReason !== terminal.endReason ||
          runtimeResult.turns !== terminal.turns ||
          runtimeResult.finalStateHash !== terminal.finalStateHash ||
          runtimeResult.appliedActions !== terminal.appliedActions ||
          (revision === 0 ? terminalCommandCount !== 0 : terminalCommandCount !== 1)
        ) {
          throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
        }
      } else if (
        runtimeResult !== null ||
        terminal.turns !== runtimeStatus.turn ||
        terminal.finalStateHash !== runtimeStatus.stateHash ||
        terminal.appliedActions !== runtimeStatus.appliedActions ||
        terminalCommandCount !== 0
      ) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
    }

    this.battleCommands.clear();
    for (const command of hydratedCommands) {
      this.battleCommands.remember(command.commandId, command.identity, command.result);
    }
    this.battleRevision = revision;
    this.battleProjectionCheckpoint = runtime.authoritativeCheckpoint();
    this.battleSteps = structuredClone(restoredSteps);
    this.battleRuntime = lifecycle.lifecycle_state === 'active' ? runtime : null;
  }

  private loadPvpClockRow(): PvpClockRow | undefined {
    return this.ctx.storage.sql.exec<PvpClockRow>(
      `SELECT preset, p1_remaining_budget_ms, p1_big_timeout_streak, p1_big_timeout_total,
              p1_disconnected_at_ms,
              p2_remaining_budget_ms, p2_big_timeout_streak, p2_big_timeout_total,
              p2_disconnected_at_ms,
              decision_seat, decision_kind, decision_started_at_ms
         FROM pvp_clock WHERE clock_key = 1`,
    ).toArray()[0];
  }

  private writePvpClockState(
    state: PvpClockState,
    decisionSeat: MatchSeatId,
    decisionKind: DecisionKind,
    decisionStartedAtMs: number,
  ): void {
    const p1 = state.seats['player-1'];
    const p2 = state.seats['player-2'];
    this.ctx.storage.sql.exec(
      `INSERT INTO pvp_clock (
         clock_key, preset, p1_remaining_budget_ms, p1_big_timeout_streak, p1_big_timeout_total,
         p1_disconnected_at_ms,
         p2_remaining_budget_ms, p2_big_timeout_streak, p2_big_timeout_total,
         p2_disconnected_at_ms,
         decision_seat, decision_kind, decision_started_at_ms
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(clock_key) DO UPDATE SET
         preset = excluded.preset,
         p1_remaining_budget_ms = excluded.p1_remaining_budget_ms,
         p1_big_timeout_streak = excluded.p1_big_timeout_streak,
         p1_big_timeout_total = excluded.p1_big_timeout_total,
         p1_disconnected_at_ms = excluded.p1_disconnected_at_ms,
         p2_remaining_budget_ms = excluded.p2_remaining_budget_ms,
         p2_big_timeout_streak = excluded.p2_big_timeout_streak,
         p2_big_timeout_total = excluded.p2_big_timeout_total,
         p2_disconnected_at_ms = excluded.p2_disconnected_at_ms,
         decision_seat = excluded.decision_seat,
         decision_kind = excluded.decision_kind,
         decision_started_at_ms = excluded.decision_started_at_ms`,
      state.preset,
      p1.remainingBudgetMs,
      p1.bigTimeoutStreak,
      p1.bigTimeoutTotal,
      p1.disconnectedAtEpochMs,
      p2.remainingBudgetMs,
      p2.bigTimeoutStreak,
      p2.bigTimeoutTotal,
      p2.disconnectedAtEpochMs,
      decisionSeat,
      decisionKind,
      decisionStartedAtMs,
    );
  }

  /**
   * OLG-303: charge等pvpClock対象外のフェーズへ進んだ時用。budget/streak/切断状態の数値だけ
   * 保存し、decision_seat/decision_kind/decision_started_at_msは直前の値のまま触らない
   * （pvp_clock行がまだ無ければ何もしない＝そもそも意思決定計測が始まっていない）。deadlineは
   * 呼び出し側のclearPvpClockDeadlineで別途消すため、古いdecision列が残っても次にdeadlineが
   * 立つまでは参照されない。
   */
  private writePvpClockBudgetOnly(state: PvpClockState): void {
    const p1 = state.seats['player-1'];
    const p2 = state.seats['player-2'];
    this.ctx.storage.sql.exec(
      `UPDATE pvp_clock SET
         preset = ?, p1_remaining_budget_ms = ?, p1_big_timeout_streak = ?,
         p1_big_timeout_total = ?, p1_disconnected_at_ms = ?,
         p2_remaining_budget_ms = ?, p2_big_timeout_streak = ?,
         p2_big_timeout_total = ?, p2_disconnected_at_ms = ?
       WHERE clock_key = 1`,
      state.preset,
      p1.remainingBudgetMs,
      p1.bigTimeoutStreak,
      p1.bigTimeoutTotal,
      p1.disconnectedAtEpochMs,
      p2.remainingBudgetMs,
      p2.bigTimeoutStreak,
      p2.bigTimeoutTotal,
      p2.disconnectedAtEpochMs,
    );
  }

  private upsertPvpClockDeadline(dueAtEpochMs: number): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO do_deadline (deadline_key, deadline_kind, due_at_ms)
       VALUES (?, ?, ?)
       ON CONFLICT(deadline_key) DO UPDATE SET
         deadline_kind = excluded.deadline_kind,
         due_at_ms = excluded.due_at_ms`,
      PVP_CLOCK_DEADLINE_KEY,
      PVP_CLOCK_DEADLINE_KIND,
      dueAtEpochMs,
    );
  }

  private clearPvpClockDeadline(): void {
    this.ctx.storage.sql.exec(
      `DELETE FROM do_deadline WHERE deadline_key = ?`,
      PVP_CLOCK_DEADLINE_KEY,
    );
  }

  /**
   * OLG-303: match_kind==='pvp'かつ試合が続く時だけ呼ぶ。直後の意思決定者(phase→
   * DecisionKindの対応)へpvp_clock行とdo_deadlineを揃えて確定する。呼び出し側は既に
   * storage.transaction内にいる前提（deadline行の変更をstate更新と同一トランザクションに含める
   * ため）。phaseがcharge等(pvpClock対象外)ならdeadlineだけ消し、次にguard/choice/playへ
   * 進んだ時の次回commitで改めて書かれる。
   */
  private schedulePvpDecision(
    clockState: PvpClockState,
    status: NpcBattleStatus,
    nowEpochMs: number,
  ): void {
    const decisionKind = pvpDecisionKindForPhase(status.phase);
    if (!decisionKind || status.actingPlayer === null) {
      this.writePvpClockBudgetOnly(clockState);
      this.clearPvpClockDeadline();
      return;
    }
    const decisionSeat = seatForEnginePlayer(status.actingPlayer);
    this.writePvpClockState(clockState, decisionSeat, decisionKind, nowEpochMs);
    this.upsertPvpClockDeadline(
      pvpClockDeadlineAtMs(clockState, decisionSeat, decisionKind, nowEpochMs),
    );
  }

  private battleLifecycleRow(): BattleLifecycleRow | undefined {
    return this.ctx.storage.sql.exec<BattleLifecycleRow>(
      `SELECT match_id, lifecycle_state, match_kind, account_id, session_id, session_version,
              seat_id, assignment_version, account_id_p2, session_id_p2, session_version_p2,
              assignment_version_p2, rated, seed, adapter_version, engine_version,
              content_version, format_version_id, npc_policy_id, started_at_ms,
              terminal_at_ms, terminal_reason, winner, engine_end_reason, turns,
              final_state_hash, applied_actions, persistence_version
         FROM match_battle_lifecycle WHERE lifecycle_key = 1`,
    ).toArray()[0];
  }

  private lifecycleVersionsMatch(
    lifecycle: BattleLifecycleRow,
    versions: EngineBattleVersions,
  ): boolean {
    return (
      lifecycle.adapter_version === versions.adapterVersion &&
      lifecycle.engine_version === versions.engineVersion &&
      lifecycle.content_version === versions.contentVersion &&
      lifecycle.format_version_id === versions.formatVersionId &&
      lifecycle.npc_policy_id === versions.npcPolicyId
    );
  }

  /**
   * OLG-302: viewerSeatはaccess制御(requireBattleLifecycle)で解決済みの前提で、返す
   * principal/assignmentVersionをそのseatの列(player-2ならaccount_id_p2等)から組み立てる。
   * 既定はplayer-1のまま(既存NPC呼び出しは無改修)。
   */
  private lifecycleFromRow(
    row: BattleLifecycleRow,
    viewerSeat: MatchSeatId = 'player-1',
  ): NpcBattleLifecycle {
    const viewerAccountId = viewerSeat === 'player-1' ? row.account_id : row.account_id_p2;
    const viewerSessionId = viewerSeat === 'player-1' ? row.session_id : row.session_id_p2;
    const viewerSessionVersion =
      viewerSeat === 'player-1' ? row.session_version : row.session_version_p2;
    const viewerAssignmentVersion =
      viewerSeat === 'player-1' ? row.assignment_version : row.assignment_version_p2;
    if (
      !isLifecycleState(row.lifecycle_state) ||
      row.match_id !== this.ctx.id.name ||
      row.seat_id !== 'player-1' ||
      (viewerSeat === 'player-2' && row.match_kind !== 'pvp') ||
      typeof viewerAccountId !== 'string' ||
      !UUID_PATTERN.test(viewerAccountId) ||
      typeof viewerSessionId !== 'string' ||
      !UUID_PATTERN.test(viewerSessionId) ||
      !positiveInteger(viewerSessionVersion) ||
      !validBattleSeed(row.seed) ||
      row.adapter_version !== ENGINE_BATTLE_ADAPTER_VERSION ||
      row.npc_policy_id !== G1_NPC_POLICY_ID ||
      typeof row.engine_version !== 'string' ||
      typeof row.content_version !== 'string' ||
      typeof row.format_version_id !== 'string' ||
      !positiveInteger(row.started_at_ms) ||
      (viewerAssignmentVersion !== null && !positiveInteger(viewerAssignmentVersion)) ||
      (row.lifecycle_state === 'provisioning' &&
        (viewerAssignmentVersion !== null || row.persistence_version !== null)) ||
      ((row.lifecycle_state === 'active' ||
        row.lifecycle_state === 'finished' ||
        row.lifecycle_state === 'abandoned') &&
        (!positiveInteger(viewerAssignmentVersion) ||
          row.persistence_version !== BATTLE_PERSISTENCE_VERSION))
    ) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }

    let terminalResult: NpcBattleTerminalResult | null = null;
    if (row.lifecycle_state === 'finished') {
      if (
        !positiveInteger(row.terminal_at_ms) ||
        row.terminal_at_ms < row.started_at_ms ||
        row.terminal_reason !== null ||
        (row.winner !== null && row.winner !== HUMAN_PLAYER && row.winner !== NPC_PLAYER) ||
        (row.engine_end_reason !== 'wipeout' &&
          row.engine_end_reason !== 'deckout' &&
          row.engine_end_reason !== 'turnLimit') ||
        !Number.isSafeInteger(row.turns) ||
        Number(row.turns) < 0 ||
        typeof row.final_state_hash !== 'string' ||
        row.final_state_hash.length === 0 ||
        !Number.isSafeInteger(row.applied_actions) ||
        Number(row.applied_actions) < 0
      ) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      terminalResult = {
        kind: 'finished',
        winner: row.winner as 0 | 1 | null,
        endReason: row.engine_end_reason,
        turns: row.turns as number,
        finalStateHash: row.final_state_hash,
        appliedActions: row.applied_actions as number,
      };
    } else if (row.lifecycle_state === 'cancelled') {
      const hasNoRuntimeResult =
        row.turns === null && row.final_state_hash === null && row.applied_actions === null;
      const hasCompleteRuntimeResult =
        Number.isSafeInteger(row.turns) &&
        Number(row.turns) >= 0 &&
        typeof row.final_state_hash === 'string' &&
        row.final_state_hash.length > 0 &&
        Number.isSafeInteger(row.applied_actions) &&
        Number(row.applied_actions) >= 0;
      if (
        !positiveInteger(row.terminal_at_ms) ||
        !isCancellationReason(row.terminal_reason) ||
        row.winner !== null ||
        row.engine_end_reason !== null ||
        (!hasNoRuntimeResult && !hasCompleteRuntimeResult) ||
        (hasNoRuntimeResult && row.assignment_version !== null) ||
        (hasNoRuntimeResult && row.persistence_version !== null) ||
        (hasCompleteRuntimeResult &&
          (!positiveInteger(row.assignment_version) ||
            row.persistence_version !== BATTLE_PERSISTENCE_VERSION))
      ) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      terminalResult = {
        kind: 'cancelled',
        winner: null,
        reason: row.terminal_reason,
        turns: row.turns,
        finalStateHash: row.final_state_hash,
        appliedActions: row.applied_actions,
      };
    } else if (row.lifecycle_state === 'abandoned') {
      // OLG-301: NPC戦はwinner===NPC_PLAYER固定のまま(無改修)。PvPはHUMAN_PLAYER(player-1)/
      // NPC_PLAYER(player-2のengine index)のどちらも離脱していない側の勝ちとして許す。
      const winnerIsValid =
        row.match_kind === 'pvp'
          ? row.winner === HUMAN_PLAYER || row.winner === NPC_PLAYER
          : row.winner === NPC_PLAYER;
      if (
        !positiveInteger(row.terminal_at_ms) ||
        !isAbandonReason(row.terminal_reason) ||
        !winnerIsValid ||
        row.engine_end_reason !== null ||
        !Number.isSafeInteger(row.turns) ||
        Number(row.turns) < 0 ||
        typeof row.final_state_hash !== 'string' ||
        row.final_state_hash.length === 0 ||
        !Number.isSafeInteger(row.applied_actions) ||
        Number(row.applied_actions) < 0
      ) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      terminalResult = {
        kind: 'abandoned',
        winner: row.winner as 0 | 1,
        reason: row.terminal_reason,
        turns: row.turns as number,
        finalStateHash: row.final_state_hash,
        appliedActions: row.applied_actions as number,
      };
    } else if (
      row.terminal_at_ms !== null ||
      row.terminal_reason !== null ||
      row.winner !== null ||
      row.engine_end_reason !== null ||
      row.turns !== null ||
      row.final_state_hash !== null ||
      row.applied_actions !== null
    ) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }

    return {
      matchId: row.match_id,
      state: row.lifecycle_state,
      principal: {
        accountId: viewerAccountId,
        sessionId: viewerSessionId,
        sessionVersion: viewerSessionVersion,
      },
      seatId: viewerSeat,
      assignmentVersion: viewerAssignmentVersion,
      seed: row.seed,
      versions: {
        adapterVersion: ENGINE_BATTLE_ADAPTER_VERSION,
        engineVersion: row.engine_version,
        contentVersion: row.content_version,
        formatVersionId: row.format_version_id,
        npcPolicyId: G1_NPC_POLICY_ID,
      },
      startedAtEpochMs: row.started_at_ms,
      terminalAtEpochMs: row.terminal_at_ms,
      terminalResult,
    };
  }

  /**
   * OLG-301: principalがこのmatchのどちらのseatに対応するか解決する。samePrincipalは
   * match_kind!=='pvp'の行に対してplayer-2側を機械的に不一致にするため、NPC戦
   * （既存の全既存呼び出し）は常にplayer-1へ収束し挙動を変えない。lifecycle行が無い/
   * どちらのseatにも一致しない場合もplayer-1を返し、以降のrequireBattleLifecycle等の
   * 既存fail-closedチェックへ判定を委ねる。
   */
  private resolveActingSeat(principal: MatchSessionPrincipal): MatchSeatId {
    const lifecycle = this.battleLifecycleRow();
    if (lifecycle && samePrincipal(lifecycle, principal, 'player-2')) {
      return 'player-2';
    }
    return 'player-1';
  }

  private requireBattleLifecycle(
    principal: MatchSessionPrincipal,
    requireCurrentSession: boolean,
    seatId: MatchSeatId = 'player-1',
  ): BattleLifecycleRow {
    const lifecycle = this.battleLifecycleRow();
    if (!lifecycle) throw new MatchBattleError('MATCH_BATTLE_NOT_STARTED');
    this.lifecycleFromRow(lifecycle);
    if (!samePrincipal(lifecycle, principal, seatId)) {
      throw new MatchBattleError('MATCH_BATTLE_ACCESS_DENIED');
    }
    if (requireCurrentSession) {
      const invalidation = this.ctx.storage.sql.exec<{ invalidated_version: number }>(
        `SELECT invalidated_version FROM match_session_invalidation WHERE session_id = ?`,
        principal.sessionId,
      ).toArray()[0];
      if (invalidation && invalidation.invalidated_version > principal.sessionVersion) {
        throw new MatchBattleError('MATCH_BATTLE_ACCESS_DENIED');
      }
      if (lifecycle.lifecycle_state === 'active') {
        const assignment = this.ctx.storage.sql.exec<{ found: number }>(
          `SELECT 1 AS found FROM match_seat_assignment
            WHERE seat_id = ? AND account_id = ? AND session_id = ?
              AND session_version = ? AND assignment_version = ?
              AND coordinator_registration_id IS NOT NULL
              AND coordinator_registration_epoch_ms IS NOT NULL`,
          seatId,
          principal.accountId,
          principal.sessionId,
          principal.sessionVersion,
          seatId === 'player-1' ? lifecycle.assignment_version : lifecycle.assignment_version_p2,
        ).toArray();
        if (assignment.length !== 1) {
          throw new MatchBattleError('MATCH_BATTLE_ACCESS_DENIED');
        }
      }
    }
    return lifecycle;
  }

  private requireBattleRuntime(): EngineBattleAdapter {
    if (!this.battleRuntime) throw new MatchBattleError('MATCH_STATE_UNAVAILABLE');
    return this.battleRuntime;
  }

  private requireBattleRevision(): MatchRevision {
    if (this.battleRevision === null) {
      throw new MatchBattleError('MATCH_STATE_UNAVAILABLE');
    }
    return this.battleRevision;
  }

  private revisionMismatchCommandResult(
    command: MatchCommandCandidate,
    revision: MatchRevision,
    relation: RevisionMismatchCommandResult['relation'],
  ): RevisionMismatchCommandResult {
    return {
      type: 'matchCommandResult',
      state: 'rejected',
      matchId: command.matchId,
      commandId: command.commandId,
      errorCode: 'MATCH_REVISION_MISMATCH',
      revision,
      relation,
    };
  }

  private actionOrTerminalCommandResult(
    command: MatchCommandCandidate,
    errorCode: ActionOrTerminalCommandResult['errorCode'],
    revision: MatchRevision,
  ): ActionOrTerminalCommandResult {
    return {
      type: 'matchCommandResult',
      state: 'rejected',
      matchId: command.matchId,
      commandId: command.commandId,
      errorCode,
      revision,
    };
  }

  private commandIdConflictResult(
    command: MatchCommandCandidate,
    originalRevision: MatchRevision,
  ): CommandIdConflictResult {
    return {
      type: 'matchCommandResult',
      state: 'rejected',
      matchId: command.matchId,
      commandId: command.commandId,
      errorCode: 'MATCH_COMMAND_ID_CONFLICT',
      originalRevision,
    };
  }

  private rememberCommandResult(
    command: MatchCommandCandidate,
    identity: MatchCommandPayloadIdentity,
    result: StoredMatchCommandResult,
  ): StoredMatchCommandResult {
    try {
      return this.battleCommands.remember(command.commandId, identity, result);
    } catch (error) {
      if (error instanceof MatchCommandLedgerError) {
        if (
          error.code === 'MATCH_COMMAND_CAPACITY_EXCEEDED' ||
          error.code === 'MATCH_COMMAND_REJECTION_CAPACITY_EXCEEDED'
        ) {
          throw new MatchBattleError('MATCH_COMMAND_CAPACITY_EXCEEDED');
        }
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      throw error;
    }
  }

  private installCommittedCommandResult(
    command: MatchCommandCandidate,
    identity: MatchCommandPayloadIdentity,
    result: StoredMatchCommandResult,
  ): StoredMatchCommandResult {
    try {
      return this.rememberCommandResult(command, identity, result);
    } catch (error) {
      this.ctx.abort('MATCH_COMMAND_CACHE_INSTALL_FAILED');
      throw error;
    }
  }

  private battleImmutableHistoryBytes(): number {
    return this.ctx.storage.sql.exec<{ byte_count: number }>(
      `SELECT
         COALESCE((SELECT SUM(length(CAST(header_json AS BLOB)) +
                              length(CAST(initial_battle_cards_json AS BLOB)))
                     FROM match_battle_manifest), 0) +
         COALESCE((SELECT SUM(length(CAST(canonical_payload AS BLOB)) +
                              length(CAST(receipt_json AS BLOB)))
                     FROM match_battle_command), 0) +
         COALESCE((SELECT SUM(length(CAST(step_json AS BLOB)))
                     FROM match_battle_step), 0) +
         COALESCE((SELECT SUM(length(CAST(event_json AS BLOB)))
                     FROM match_battle_event), 0) AS byte_count`,
    ).one().byte_count;
  }

  private prepareBattleRuntimePersistence(
    runtime: EngineBattleAdapter,
    appendedSteps: readonly AppliedBattleStep[],
    commandId: MatchCommandId | null,
    commandRevision: MatchRevision,
    currentEventCount: number,
  ): PreparedBattleRuntimePersistence {
    const checkpoint = runtime.authoritativeCheckpoint();
    if (
      !nonNegativeInteger(currentEventCount) ||
      currentEventCount > MAX_PERSISTED_BATTLE_EVENTS ||
      checkpoint.stepCount > MAX_PERSISTED_BATTLE_STEPS ||
      appendedSteps.length > checkpoint.stepCount ||
      runtime.commandRevision() !== commandRevision ||
      !STATE_HASH_PATTERN.test(checkpoint.currentStateHash) ||
      !IDENTITY_HASH_PATTERN.test(checkpoint.currentIdentityHash)
    ) {
      throw new MatchBattleError('MATCH_COMMAND_CAPACITY_EXCEEDED');
    }
    const firstSequence = checkpoint.stepCount - appendedSteps.length;
    let eventCursor = currentEventCount;
    let encodedBytes = 0;
    const steps: PreparedBattleStepInsert[] = [];
    for (const [offset, step] of appendedSteps.entries()) {
      if (
        step.sequence !== firstSequence + offset ||
        !STATE_HASH_PATTERN.test(step.stateHash) ||
        !IDENTITY_HASH_PATTERN.test(step.identityHash) ||
        !Array.isArray(step.events)
      ) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      const stepJson = encodePersistedJson(
        persistedBattleStepValue(step),
        MAX_PERSISTED_STEP_BYTES,
      );
      const eventJson = step.events.map((event) =>
        encodePersistedJson(event, MAX_PERSISTED_EVENT_BYTES));
      if (eventCursor + eventJson.length > MAX_PERSISTED_BATTLE_EVENTS) {
        throw new MatchBattleError('MATCH_COMMAND_CAPACITY_EXCEEDED');
      }
      encodedBytes += jsonBytes(stepJson);
      for (const encoded of eventJson) encodedBytes += jsonBytes(encoded);
      steps.push({
        step: structuredClone(step),
        commandId,
        commandRevision,
        stepJson,
        eventStartSequence: eventCursor,
        eventJson,
      });
      eventCursor += eventJson.length;
    }
    const stateJson = encodePersistedJson(checkpoint.state, MAX_PERSISTED_STATE_BYTES);
    const battleCardsJson = encodePersistedJson(
      checkpoint.battleCards,
      MAX_PERSISTED_BATTLE_CARDS_BYTES,
    );
    encodedBytes += jsonBytes(stateJson) + jsonBytes(battleCardsJson);
    if (
      checkpoint.state.eventSeq !== eventCursor ||
      (checkpoint.stepCount > 0 &&
        (checkpoint.currentStateHash !== appendedSteps.at(-1)?.stateHash ||
          checkpoint.currentIdentityHash !== appendedSteps.at(-1)?.identityHash))
    ) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }
    return {
      checkpoint,
      stateJson,
      battleCardsJson,
      steps,
      nextEventCount: eventCursor,
      encodedBytes,
    };
  }

  private writePreparedBattleSteps(steps: readonly PreparedBattleStepInsert[]): void {
    for (const prepared of steps) {
      this.ctx.storage.sql.exec(
        `INSERT INTO match_battle_step (
           step_sequence, command_id, command_revision, player, source, step_json,
           state_hash, identity_hash, event_start_sequence, event_count
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        prepared.step.sequence,
        prepared.commandId,
        prepared.commandRevision,
        prepared.step.player,
        prepared.step.source,
        prepared.stepJson,
        prepared.step.stateHash,
        prepared.step.identityHash,
        prepared.eventStartSequence,
        prepared.eventJson.length,
      );
      for (const [ordinal, eventJson] of prepared.eventJson.entries()) {
        this.ctx.storage.sql.exec(
          `INSERT INTO match_battle_event (
             event_sequence, step_sequence, ordinal, event_json
           ) VALUES (?, ?, ?, ?)`,
          prepared.eventStartSequence + ordinal,
          prepared.step.sequence,
          ordinal,
          eventJson,
        );
      }
    }
  }

  private writeCommandRecord(
    recordSequence: number,
    seatId: MatchSeatId,
    command: MatchCommandCandidate,
    identity: MatchCommandPayloadIdentity,
    result: StoredMatchCommandResult,
    receiptJson: string,
    terminal: boolean,
    createdAtEpochMs: number,
  ): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO match_battle_command (
         record_sequence, command_id, match_id, seat_id, expected_revision,
         canonical_payload, payload_digest, result_state, result_revision,
         receipt_json, terminal_flag, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      recordSequence,
      command.commandId,
      command.matchId,
      seatId,
      command.expectedRevision,
      identity.canonicalPayload,
      identity.payloadDigest,
      result.state,
      result.revision,
      receiptJson,
      terminal ? 1 : 0,
      createdAtEpochMs,
    );
  }

  private async persistRejectedCommandResult(
    seatId: MatchSeatId,
    command: MatchCommandCandidate,
    identity: MatchCommandPayloadIdentity,
    result: StoredMatchCommandResult & { state: 'rejected' },
  ): Promise<StoredMatchCommandResult> {
    if (!this.battleCommands.hasCapacity('rejected')) {
      throw new MatchBattleError('MATCH_COMMAND_CAPACITY_EXCEEDED');
    }
    const state = this.ctx.storage.sql.exec<BattleStateRow>(
      `SELECT match_id, revision, step_count, event_count, command_count,
              rejection_count, state_json, battle_cards_json, current_state_hash,
              current_identity_hash, updated_at_ms
         FROM match_battle_state WHERE state_key = 1`,
    ).toArray()[0];
    const receiptJson = encodePersistedJson(result, MAX_PERSISTED_RECEIPT_BYTES);
    if (
      !state ||
      state.match_id !== command.matchId ||
      state.revision !== this.requireBattleRevision() ||
      state.command_count !== this.battleCommands.size ||
      state.rejection_count !== this.battleCommands.rejectedSize
    ) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }
    if (
      this.battleImmutableHistoryBytes() +
        jsonBytes(identity.canonicalPayload) +
        jsonBytes(receiptJson) +
        jsonBytes(state.state_json) +
        jsonBytes(state.battle_cards_json) >
      MAX_PERSISTED_BATTLE_HISTORY_BYTES
    ) {
      throw new MatchBattleError('MATCH_COMMAND_CAPACITY_EXCEEDED');
    }
    const now = Math.max(Date.now(), state.updated_at_ms);
    this.ctx.storage.transactionSync(() => {
      this.writeCommandRecord(
        state.command_count,
        seatId,
        command,
        identity,
        result,
        receiptJson,
        false,
        now,
      );
      const updated = this.ctx.storage.sql.exec<{ command_count: number }>(
        `UPDATE match_battle_state
            SET command_count = command_count + 1,
                rejection_count = rejection_count + 1,
                updated_at_ms = ?
          WHERE state_key = 1 AND match_id = ? AND revision = ?
            AND command_count = ? AND rejection_count = ?
          RETURNING command_count`,
        now,
        command.matchId,
        state.revision,
        state.command_count,
        state.rejection_count,
      ).toArray();
      if (updated.length !== 1) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
    });
    await this.runBattleCommandCutpoint(
      () => this.afterBattleCommandCommit(),
      'MATCH_COMMAND_POST_COMMIT_FAILED',
    );
    const installed = this.installCommittedCommandResult(command, identity, result);
    await this.runBattleCommandCutpoint(
      () => this.afterBattleCommandInstall(),
      'MATCH_COMMAND_POST_INSTALL_FAILED',
    );
    return installed;
  }

  private async persistAcceptedCommandResult(
    lifecycle: BattleLifecycleRow,
    seatId: MatchSeatId,
    currentRuntime: EngineBattleAdapter,
    nextRuntime: EngineBattleAdapter,
    appendedSteps: readonly AppliedBattleStep[],
    command: MatchCommandCandidate,
    identity: MatchCommandPayloadIdentity,
    baseRevision: MatchRevision,
    nextRevision: MatchRevision,
    pvpClockUpdate: PvpClockCommandUpdate = null,
  ): Promise<AcceptedMatchCommandResult> {
    if (!this.battleCommands.hasCapacity('accepted')) {
      throw new MatchBattleError('MATCH_COMMAND_CAPACITY_EXCEEDED');
    }
    const state = this.ctx.storage.sql.exec<BattleStateRow>(
      `SELECT match_id, revision, step_count, event_count, command_count,
              rejection_count, state_json, battle_cards_json, current_state_hash,
              current_identity_hash, updated_at_ms
         FROM match_battle_state WHERE state_key = 1`,
    ).toArray()[0];
    const currentSnapshot = currentRuntime.authoritativeSnapshot();
    if (
      !state ||
      state.match_id !== command.matchId ||
      state.revision !== baseRevision ||
      command.expectedRevision !== baseRevision ||
      state.command_count !== this.battleCommands.size ||
      state.rejection_count !== this.battleCommands.rejectedSize ||
      state.step_count !== currentSnapshot.steps.length ||
      state.step_count !== this.battleSteps.length ||
      state.event_count !== currentSnapshot.state.eventSeq ||
      state.current_state_hash !== currentSnapshot.currentStateHash ||
      state.current_identity_hash !== currentSnapshot.currentIdentityHash ||
      state.state_json !== canonicalBattlePersistenceJson(currentSnapshot.state) ||
      state.battle_cards_json !== canonicalBattlePersistenceJson(currentSnapshot.battleCards) ||
      appendedSteps.length < 1 ||
      appendedSteps[0]?.source !== 'human' ||
      appendedSteps[0]?.player !== enginePlayerForSeat(seatId) ||
      appendedSteps.filter((step) => step.source === 'human').length !== 1
    ) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }
    const nextBattleSteps = this.battleSteps.concat(structuredClone(appendedSteps));
    const preparedRuntime = this.prepareBattleRuntimePersistence(
      nextRuntime,
      appendedSteps,
      command.commandId,
      nextRevision,
      state.event_count,
    );
    if (
      preparedRuntime.checkpoint.stepCount !== state.step_count + appendedSteps.length ||
      preparedRuntime.checkpoint.stepCount > MAX_PERSISTED_BATTLE_STEPS
    ) {
      throw new MatchBattleError('MATCH_COMMAND_CAPACITY_EXCEEDED');
    }
    const result: AcceptedMatchCommandResult = {
      type: 'matchCommandResult',
      state: 'accepted',
      matchId: command.matchId,
      commandId: command.commandId,
      baseRevision,
      revision: nextRevision,
    };
    const receiptJson = encodePersistedJson(result, MAX_PERSISTED_RECEIPT_BYTES);
    const terminalResult = nextRuntime.result();
    const terminal = terminalResult
      ? this.prepareBattleTerminal(lifecycle, this.finishedTerminalResult(terminalResult))
      : null;
    if (
      this.battleImmutableHistoryBytes() +
        jsonBytes(identity.canonicalPayload) +
        jsonBytes(receiptJson) +
        preparedRuntime.encodedBytes >
      MAX_PERSISTED_BATTLE_HISTORY_BYTES
    ) {
      throw new MatchBattleError('MATCH_COMMAND_CAPACITY_EXCEEDED');
    }
    const now = Math.max(Date.now(), state.updated_at_ms);
    await this.ctx.storage.transaction(async (transaction) => {
      this.writeCommandRecord(
        state.command_count,
        seatId,
        command,
        identity,
        result,
        receiptJson,
        terminal !== null,
        now,
      );
      this.writePreparedBattleSteps(preparedRuntime.steps);
      const updated = this.ctx.storage.sql.exec<{ revision: number }>(
        `UPDATE match_battle_state
            SET revision = ?, step_count = ?, event_count = ?,
                command_count = command_count + 1,
                state_json = ?, battle_cards_json = ?,
                current_state_hash = ?, current_identity_hash = ?, updated_at_ms = ?
          WHERE state_key = 1 AND match_id = ? AND revision = ?
            AND step_count = ? AND event_count = ? AND command_count = ?
            AND rejection_count = ? AND current_state_hash = ?
            AND current_identity_hash = ?
          RETURNING revision`,
        nextRevision,
        preparedRuntime.checkpoint.stepCount,
        preparedRuntime.nextEventCount,
        preparedRuntime.stateJson,
        preparedRuntime.battleCardsJson,
        preparedRuntime.checkpoint.currentStateHash,
        preparedRuntime.checkpoint.currentIdentityHash,
        now,
        command.matchId,
        baseRevision,
        state.step_count,
        state.event_count,
        state.command_count,
        state.rejection_count,
        state.current_state_hash,
        state.current_identity_hash,
      ).toArray();
      if (updated.length !== 1 || updated[0]?.revision !== nextRevision) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      if (terminal) {
        this.writeBattleTerminal(terminal);
        if (lifecycle.match_kind === 'pvp') this.clearPvpClockDeadline();
        await this.ensureNextAlarmInTransaction(transaction);
      } else if (pvpClockUpdate) {
        this.schedulePvpDecision(pvpClockUpdate.state, pvpClockUpdate.status, now);
        await this.ensureNextAlarmInTransaction(transaction);
      }
    });

    await this.runBattleCommandCutpoint(
      () => this.afterBattleCommandCommit(),
      'MATCH_COMMAND_POST_COMMIT_FAILED',
    );
    const installed = this.installCommittedCommandResult(command, identity, result);
    this.battleRevision = nextRevision;
    this.battleProjectionCheckpoint = structuredClone(preparedRuntime.checkpoint);
    this.battleSteps = nextBattleSteps;
    this.battleRuntime = terminal ? null : nextRuntime;
    await this.runBattleCommandCutpoint(
      () => this.afterBattleCommandInstall(),
      'MATCH_COMMAND_POST_INSTALL_FAILED',
    );
    return installed as AcceptedMatchCommandResult;
  }

  /**
   * OLG-303: pvp-clockの自動処理（pass/skipTurnStart/endPlay）専用のcommit経路。
   * persistAcceptedCommandResultと同じ形（match_battle_stateの楽観的並行制御・
   * prepareBattleRuntimePersistence・writePreparedBattleSteps）を踏襲するが、この一手は
   * クライアントcommandではないため、command ledger（battleCommands/command_count/
   * rejection_count/receipt）には一切触れない（既存の同期不変条件state.command_count===
   * this.battleCommands.sizeを崩さないよう、両方とも変更しないままにする）。
   * commandIdはprepareBattleRuntimePersistenceへnull（PvP開始時の初期stepと同じ扱い）。
   */
  private async commitPvpAutoStep(
    lifecycle: BattleLifecycleRow,
    seatId: MatchSeatId,
    currentRuntime: EngineBattleAdapter,
    prepared: ReturnType<EngineBattleAdapter['prepareActorAction']>,
    baseRevision: MatchRevision,
    clockState: PvpClockState,
  ): Promise<void> {
    const nextRuntime = prepared.nextRuntime;
    const appendedSteps = prepared.transition.steps;
    const nextRevision = parseMatchRevision((baseRevision as number) + 1);
    if (
      nextRevision === null ||
      currentRuntime.commandRevision() !== baseRevision ||
      nextRuntime.commandRevision() !== nextRevision
    ) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }
    const state = this.ctx.storage.sql.exec<BattleStateRow>(
      `SELECT match_id, revision, step_count, event_count, command_count,
              rejection_count, state_json, battle_cards_json, current_state_hash,
              current_identity_hash, updated_at_ms
         FROM match_battle_state WHERE state_key = 1`,
    ).toArray()[0];
    const currentSnapshot = currentRuntime.authoritativeSnapshot();
    const matchId = this.ctx.id.name;
    if (
      !state ||
      !matchId ||
      state.match_id !== matchId ||
      state.revision !== baseRevision ||
      state.command_count !== this.battleCommands.size ||
      state.rejection_count !== this.battleCommands.rejectedSize ||
      state.step_count !== currentSnapshot.steps.length ||
      state.step_count !== this.battleSteps.length ||
      state.event_count !== currentSnapshot.state.eventSeq ||
      state.current_state_hash !== currentSnapshot.currentStateHash ||
      state.current_identity_hash !== currentSnapshot.currentIdentityHash ||
      state.state_json !== canonicalBattlePersistenceJson(currentSnapshot.state) ||
      state.battle_cards_json !== canonicalBattlePersistenceJson(currentSnapshot.battleCards) ||
      appendedSteps.length < 1 ||
      appendedSteps[0]?.source !== 'human' ||
      appendedSteps[0]?.player !== enginePlayerForSeat(seatId) ||
      appendedSteps.filter((step) => step.source === 'human').length !== 1
    ) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }
    // OLG-303: match_battle_stepのCHECK(command_id IS NOT NULL OR (source='npc' AND
    // command_revision=0))は、source='human'の行に必ずcommand_idを要求する（PvPの
    // auto stepもsource='human'扱いのため対象）。match_battle_commandへ対応行は書かない
    // （command ledger/command_countは触れない設計、コメント参照）ため、command_idは
    // matchId+revisionから決定論的に導出した合成IDにする（実在するclient commandではない
    // ことが分かるよう、同じ入力からは常に同じIDになる）。
    const autoCommandId = await pvpAutoCommandId(matchId, nextRevision as unknown as number);
    const nextBattleSteps = this.battleSteps.concat(structuredClone(appendedSteps));
    const preparedRuntime = this.prepareBattleRuntimePersistence(
      nextRuntime,
      appendedSteps,
      autoCommandId,
      nextRevision,
      state.event_count,
    );
    if (
      preparedRuntime.checkpoint.stepCount !== state.step_count + appendedSteps.length ||
      preparedRuntime.checkpoint.stepCount > MAX_PERSISTED_BATTLE_STEPS
    ) {
      throw new MatchBattleError('MATCH_COMMAND_CAPACITY_EXCEEDED');
    }
    const terminalResult = nextRuntime.result();
    const terminal = terminalResult
      ? this.prepareBattleTerminal(lifecycle, this.finishedTerminalResult(terminalResult))
      : null;
    if (
      this.battleImmutableHistoryBytes() + preparedRuntime.encodedBytes >
      MAX_PERSISTED_BATTLE_HISTORY_BYTES
    ) {
      throw new MatchBattleError('MATCH_COMMAND_CAPACITY_EXCEEDED');
    }
    const now = Math.max(Date.now(), state.updated_at_ms);
    await this.ctx.storage.transaction(async (transaction) => {
      this.writePreparedBattleSteps(preparedRuntime.steps);
      const updated = this.ctx.storage.sql.exec<{ revision: number }>(
        `UPDATE match_battle_state
            SET revision = ?, step_count = ?, event_count = ?,
                state_json = ?, battle_cards_json = ?,
                current_state_hash = ?, current_identity_hash = ?, updated_at_ms = ?
          WHERE state_key = 1 AND match_id = ? AND revision = ?
            AND step_count = ? AND event_count = ? AND command_count = ?
            AND rejection_count = ? AND current_state_hash = ?
            AND current_identity_hash = ?
          RETURNING revision`,
        nextRevision,
        preparedRuntime.checkpoint.stepCount,
        preparedRuntime.nextEventCount,
        preparedRuntime.stateJson,
        preparedRuntime.battleCardsJson,
        preparedRuntime.checkpoint.currentStateHash,
        preparedRuntime.checkpoint.currentIdentityHash,
        now,
        matchId,
        baseRevision,
        state.step_count,
        state.event_count,
        state.command_count,
        state.rejection_count,
        state.current_state_hash,
        state.current_identity_hash,
      ).toArray();
      if (updated.length !== 1 || updated[0]?.revision !== nextRevision) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      if (terminal) {
        this.writeBattleTerminal(terminal);
        this.clearPvpClockDeadline();
      } else {
        this.schedulePvpDecision(clockState, prepared.transition.status, now);
      }
      await this.ensureNextAlarmInTransaction(transaction);
    });

    await this.runBattleCommandCutpoint(
      () => this.afterBattleCommandCommit(),
      'MATCH_COMMAND_POST_COMMIT_FAILED',
    );
    this.battleRevision = nextRevision;
    this.battleProjectionCheckpoint = structuredClone(preparedRuntime.checkpoint);
    this.battleSteps = nextBattleSteps;
    this.battleRuntime = terminal ? null : nextRuntime;
    await this.runBattleCommandCutpoint(
      () => this.afterBattleCommandInstall(),
      'MATCH_COMMAND_POST_INSTALL_FAILED',
    );
    if (terminal) {
      const stored = this.battleLifecycleRow();
      if (stored) {
        await this.recordRatingForTerminalIfApplicable(stored, terminal.terminal);
        const authenticatedSockets = this.captureLifecycleAuthenticatedSockets(lifecycle);
        await this.deliverLifecycleTerminalProjection(authenticatedSockets, stored);
      }
    }
  }

  /**
   * OLG-303: do_deadline(deadline_kind='pvp-clock')が発火した時の処理。設計11.5の
   * 「自動処理」（pass/skipTurnStart/endPlayの合成commit）とTIMEOUT敗北を確定する。
   * 呼び出し側は既にalarm()のwithOperationLockの中にいる前提。
   */
  private async processPvpClockDeadline(now: number): Promise<void> {
    const lifecycle = this.battleLifecycleRow();
    if (!lifecycle || lifecycle.match_kind !== 'pvp' || lifecycle.lifecycle_state !== 'active') {
      this.clearPvpClockDeadline();
      return;
    }
    const clockRow = this.loadPvpClockRow();
    const parsedClock = clockRow ? parsePvpClockRow(clockRow) : null;
    if (!parsedClock || !this.battleRuntime) {
      this.clearPvpClockDeadline();
      return;
    }
    const evaluation = evaluateDecision(
      parsedClock.state,
      parsedClock.decisionSeat,
      parsedClock.decisionKind,
      parsedClock.decisionStartedAtMs,
      now,
    );
    if (evaluation.outcome === 'pending') {
      // 早すぎる呼び出し（通常起きない）。正確な期限へ引き直すだけで何もしない。
      this.upsertPvpClockDeadline(
        pvpClockDeadlineAtMs(
          parsedClock.state,
          parsedClock.decisionSeat,
          parsedClock.decisionKind,
          parsedClock.decisionStartedAtMs,
        ),
      );
      return;
    }
    if (evaluation.outcome === 'timeout-loss') {
      await this.terminatePvpForTimeout(lifecycle, parsedClock.decisionSeat);
      return;
    }
    const action = pvpAutoResolutionMatchAction(evaluation.autoResolution);
    const runtime = this.battleRuntime;
    let prepared: ReturnType<EngineBattleAdapter['prepareActorAction']>;
    try {
      prepared = runtime.prepareActorAction(enginePlayerForSeat(parsedClock.decisionSeat), action);
    } catch {
      // 想定外（evaluateDecisionが返したdecisionKindと現在のphaseが食い違っている等）。
      // fail closed: 何も適用せず、次のcommand/alarmでの再評価に委ねる。
      return;
    }
    const resolved = resolveDecision(
      parsedClock.state,
      parsedClock.decisionSeat,
      parsedClock.decisionKind,
      { remainingBudgetMs: evaluation.remainingBudgetMs, auto: true },
    );
    const baseRevision = this.requireBattleRevision();
    await this.commitPvpAutoStep(
      lifecycle,
      parsedClock.decisionSeat,
      runtime,
      prepared,
      baseRevision,
      resolved.state,
    );
    if (resolved.outcome.result === 'timeout-loss') {
      // 大きな時間切れの連続2回/合計3回に到達。auto stepの適用後に改めて敗北を確定する
      // （敗北者側のchess clock残量そのものは尽きていないため、直前のevaluateDecisionは
      // 'auto-resolve'のまま。ここで別途resolveDecisionの結果を見て終端させる）。
      const refreshed = this.battleLifecycleRow();
      if (refreshed && refreshed.lifecycle_state === 'active') {
        await this.terminatePvpForTimeout(refreshed, parsedClock.decisionSeat);
      }
    }
  }

  /** crash境界を明示するno-op。testはbarrierへ差し替え、本物のDO tear-downを当てる。 */
  private async afterBattleActivationCommit(): Promise<void> {}

  private async afterBattleCommandCommit(): Promise<void> {}

  private async afterBattleCommandInstall(): Promise<void> {}

  private async afterTerminalFrameSend(): Promise<void> {}

  private async afterTerminalSocketsClose(): Promise<void> {}

  private async runBattleCommandCutpoint(
    cutpoint: () => Promise<void>,
    abortReason: string,
  ): Promise<void> {
    try {
      await cutpoint();
    } catch (error) {
      this.ctx.abort(abortReason);
      throw error;
    }
  }

  private async runBattleWireCutpoint(
    cutpoint: () => Promise<void>,
    abortReason: string,
  ): Promise<void> {
    try {
      await cutpoint();
    } catch (error) {
      this.ctx.abort(abortReason);
      throw error;
    }
  }

  private finishedTerminalResult(result: NpcBattleResult): NpcBattleTerminalResult {
    return {
      kind: 'finished',
      winner: result.winner,
      endReason: result.endReason,
      turns: result.turns,
      finalStateHash: result.finalStateHash,
      appliedActions: result.appliedActions,
    };
  }

  private async reconcileFinishedRuntime(
    lifecycle: BattleLifecycleRow,
  ): Promise<BattleLifecycleRow> {
    if (lifecycle.lifecycle_state !== 'active' || !this.battleRuntime) return lifecycle;
    const result = this.battleRuntime.result();
    if (!result) return lifecycle;
    const authenticatedSockets = this.captureLifecycleAuthenticatedSockets(lifecycle);
    const terminal = await this.persistBattleTerminal(
      lifecycle,
      this.finishedTerminalResult(result),
    );
    await this.deliverLifecycleTerminalProjection(authenticatedSockets, terminal);
    return terminal;
  }

  /** 外部RPCやsocket操作をせず、同じSQLite transactionへ書ける終端planだけを作る。 */
  private prepareBattleTerminal(
    lifecycle: BattleLifecycleRow,
    terminal: NpcBattleTerminalResult,
  ): PreparedBattleTerminal {
    if (
      lifecycle.lifecycle_state !== 'provisioning' &&
      lifecycle.lifecycle_state !== 'active'
    ) {
      throw new MatchBattleError('MATCH_BATTLE_ALREADY_TERMINAL');
    }
    const matchId = this.ctx.id.name;
    if (!matchId || lifecycle.match_id !== matchId || !validBattleSeed(lifecycle.seed)) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }

    // OLG-301: match_kind==='pvp'のときだけplayer-2分のseat assignmentが並存する。NPC戦
    // （既定）は従来通りplayer-1 1件だけを前提にした検査のまま無改修。
    const isPvp = lifecycle.match_kind === 'pvp';
    const expectedSeatCount = isPvp ? 2 : 1;
    const assignments = this.ctx.storage.sql.exec<AssignmentReferenceRow>(
      `SELECT seat_id, account_id, session_id, session_version, assignment_version,
              coordinator_registration_id, coordinator_registration_epoch_ms
         FROM match_seat_assignment ORDER BY seat_id`,
    ).toArray();
    if (
      (lifecycle.lifecycle_state === 'active' && assignments.length !== expectedSeatCount) ||
      assignments.length > expectedSeatCount
    ) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }
    for (const assignment of assignments) {
      if (isPvp && assignment.seat_id === 'player-2') {
        if (
          assignment.account_id !== lifecycle.account_id_p2 ||
          assignment.session_id !== lifecycle.session_id_p2 ||
          assignment.session_version !== lifecycle.session_version_p2 ||
          (lifecycle.assignment_version_p2 !== null &&
            assignment.assignment_version !== lifecycle.assignment_version_p2) ||
          typeof assignment.coordinator_registration_id !== 'string' ||
          !UUID_PATTERN.test(assignment.coordinator_registration_id) ||
          !positiveInteger(assignment.coordinator_registration_epoch_ms)
        ) {
          throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
        }
        continue;
      }
      if (
        assignment.seat_id !== 'player-1' ||
        assignment.account_id !== lifecycle.account_id ||
        assignment.session_id !== lifecycle.session_id ||
        assignment.session_version !== lifecycle.session_version ||
        (lifecycle.assignment_version !== null &&
          assignment.assignment_version !== lifecycle.assignment_version) ||
        typeof assignment.coordinator_registration_id !== 'string' ||
        !UUID_PATTERN.test(assignment.coordinator_registration_id) ||
        !positiveInteger(assignment.coordinator_registration_epoch_ms)
      ) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
    }

    const hasRuntimeState =
      nonNegativeInteger(terminal.turns) &&
      typeof terminal.finalStateHash === 'string' &&
      STATE_HASH_PATTERN.test(terminal.finalStateHash) &&
      nonNegativeInteger(terminal.appliedActions);
    if (
      (lifecycle.lifecycle_state === 'active' && !hasRuntimeState) ||
      (terminal.kind !== 'cancelled' && !hasRuntimeState)
    ) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }
    const terminalAtEpochMs = Math.max(Date.now(), lifecycle.started_at_ms);
    const assignmentVersion = hasRuntimeState
      ? assignments.find((a) => a.seat_id === 'player-1')?.assignment_version ??
        lifecycle.assignment_version
      : lifecycle.assignment_version;
    const assignmentVersionP2 = isPvp
      ? hasRuntimeState
        ? assignments.find((a) => a.seat_id === 'player-2')?.assignment_version ??
          lifecycle.assignment_version_p2
        : lifecycle.assignment_version_p2
      : lifecycle.assignment_version_p2;
    const dueAtEpochMs = Date.now() + REFERENCE_CLEANUP_RETRY_BASE_MS;
    const releases: TerminalReleaseRow[] = assignments.map((assignment) => ({
      registration_id: assignment.coordinator_registration_id!,
      registration_epoch_ms: assignment.coordinator_registration_epoch_ms!,
      seat_id: assignment.seat_id,
      account_id: assignment.account_id,
      session_id: assignment.session_id,
      session_version: assignment.session_version,
      match_id: matchId,
      seed: lifecycle.seed,
      release_phase: TERMINAL_RELEASE_PHASE_UNREGISTER,
      retry_attempt: 0,
    }));
    // OLG-301: player-1のfallback（reservation release）はNPC専用のSessionCoordinatorDO
    // reserveNpcMatch/releaseNpcMatch機構向け。PvPはこの予約機構を使わないため、
    // seat assignmentが1件も無い状態(=何も登録されていない)ならreleaseすべき対象も無い。
    if (releases.length === 0 && !isPvp) {
      releases.push({
        registration_id: crypto.randomUUID(),
        registration_epoch_ms: this.nextReferenceEpoch(),
        seat_id: 'player-1',
        account_id: lifecycle.account_id,
        session_id: lifecycle.session_id,
        session_version: lifecycle.session_version,
        match_id: matchId,
        seed: lifecycle.seed,
        release_phase: TERMINAL_RELEASE_PHASE_RESERVATION,
        retry_attempt: 0,
      });
    }

    return {
      lifecycle,
      terminal,
      terminalAtEpochMs,
      assignmentVersion,
      assignmentVersionP2,
      dueAtEpochMs,
      releases,
    };
  }

  private writeBattleTerminal(prepared: PreparedBattleTerminal): void {
    const { lifecycle, terminal } = prepared;
    const terminalReason = terminal.kind === 'finished' ? null : terminal.reason;
    const engineEndReason = terminal.kind === 'finished' ? terminal.endReason : null;
    const persistenceVersion = terminal.finalStateHash === null
      ? null
      : BATTLE_PERSISTENCE_VERSION;
    const updated = this.ctx.storage.sql.exec<{ lifecycle_state: string }>(
      `UPDATE match_battle_lifecycle
          SET lifecycle_state = ?, assignment_version = ?, assignment_version_p2 = ?,
              terminal_at_ms = ?, terminal_reason = ?, winner = ?, engine_end_reason = ?,
              turns = ?, final_state_hash = ?, applied_actions = ?, persistence_version = ?
        WHERE lifecycle_key = 1 AND lifecycle_state = ?
          AND match_id = ? AND account_id = ? AND session_id = ?
          AND session_version = ? AND seed = ?
        RETURNING lifecycle_state`,
      terminal.kind,
      prepared.assignmentVersion,
      prepared.assignmentVersionP2,
      prepared.terminalAtEpochMs,
      terminalReason,
      terminal.winner,
      engineEndReason,
      terminal.turns,
      terminal.finalStateHash,
      terminal.appliedActions,
      persistenceVersion,
      lifecycle.lifecycle_state,
      lifecycle.match_id,
      lifecycle.account_id,
      lifecycle.session_id,
      lifecycle.session_version,
      lifecycle.seed,
    ).toArray();
    if (updated.length !== 1) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }

    for (const release of prepared.releases) {
      this.ctx.storage.sql.exec(
        `INSERT INTO match_terminal_release (
           seat_id, registration_id, registration_epoch_ms, account_id,
           session_id, session_version, match_id, seed, release_phase, retry_attempt
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        release.seat_id,
        release.registration_id,
        release.registration_epoch_ms,
        release.account_id,
        release.session_id,
        release.session_version,
        release.match_id,
        release.seed,
        release.release_phase,
      );
      this.upsertTerminalReleaseDeadline(release.registration_id, prepared.dueAtEpochMs);
    }
    this.ctx.storage.sql.exec(`DELETE FROM match_seat_token`);
    this.ctx.storage.sql.exec(`DELETE FROM match_seat_assignment`);
    // pending/verifying socketはACK対象ではない。既存ws-auth deadlineを残し、alarmで必ずcloseする。
    // authenticated socketのprojection/ACK後closeはbrowser wireを所有するOLG-124で行う。
  }

  /** ACKを外部cleanupから独立させ、commit後はalarmだけがCoordinatorへ接触する。 */
  private async persistBattleTerminal(
    lifecycle: BattleLifecycleRow,
    terminal: NpcBattleTerminalResult,
  ): Promise<BattleLifecycleRow> {
    const prepared = this.prepareBattleTerminal(lifecycle, terminal);
    await this.ctx.storage.transaction(async (transaction) => {
      this.writeBattleTerminal(prepared);
      await this.ensureNextAlarmInTransaction(transaction);
    });
    this.battleRuntime = null;
    const stored = this.battleLifecycleRow();
    if (!stored) throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    // OLG-404: writeBattleTerminalのUPDATEは古いlifecycle_stateにしかヒットしないため
    // (state不一致ならMATCH_BATTLE_STATE_INVALIDで例外)、ここに到達した時点でこの試合は
    // ちょうど一度だけ終端へ遷移した。レート反映もその一度きりのタイミングで試みる。
    await this.recordRatingForTerminalIfApplicable(stored, terminal);
    return stored;
  }

  /** OLG-404: 差し替え可能にするための生成点。本番は毎回新規のSupabaseRatingStoreを作る。 */
  private createRatingStore(): RatingStore {
    const config = createSessionRuntimeConfig(this.env);
    return new SupabaseRatingStore(config.storeCredential);
  }

  /**
   * OLG-404: レート戦(match_kind==='pvp' && rated)が実際に決着した時だけGlicko-2レートへ
   * 反映する。'cancelled'（試合開始前の取消、常にwinner=null）はレート対象外。
   * 'finished'/'abandoned'はTIMEOUT敗北も含め通常の敗北と同じに扱う（設計4.2）。
   *
   * レート更新はサーバー確定済みの対戦結果そのものには影響させない。ネットワーク障害等で
   * 失敗しても対戦の終端は既にコミット済みなので、ここでは握りつぶす
   * （再送の仕組みは次の増分の課題として残す）。
   */
  private async recordRatingForTerminalIfApplicable(
    lifecycle: BattleLifecycleRow,
    terminal: NpcBattleTerminalResult,
  ): Promise<void> {
    if (
      lifecycle.match_kind !== 'pvp' ||
      lifecycle.rated !== 1 ||
      (terminal.kind !== 'finished' && terminal.kind !== 'abandoned') ||
      !lifecycle.account_id_p2
    ) {
      return;
    }
    const parsedFormat = parseFormatVersionId(lifecycle.format_version_id);
    if (!parsedFormat) return;
    try {
      const store = this.createRatingStore();
      await applyPvpMatchResultToRating(store, {
        matchId: lifecycle.match_id,
        formatId: parsedFormat.formatId,
        accountIdA: lifecycle.account_id,
        accountIdB: lifecycle.account_id_p2,
        winnerSeat: terminal.winner,
      });
    } catch {
      // 上記コメントの通り、意図して握りつぶす。
    }
  }

  private upsertTerminalReleaseDeadline(
    registrationId: string,
    dueAtEpochMs: number,
  ): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO do_deadline (deadline_key, deadline_kind, due_at_ms)
       VALUES (?, ?, ?)
       ON CONFLICT(deadline_key) DO UPDATE SET
         deadline_kind = excluded.deadline_kind,
         due_at_ms = MIN(do_deadline.due_at_ms, excluded.due_at_ms)`,
      terminalReleaseDeadlineKey(registrationId),
      TERMINAL_RELEASE_DEADLINE_KIND,
      dueAtEpochMs,
    );
  }

  private terminalReleaseForDeadline(deadlineKey: string): TerminalReleaseRow | undefined {
    return this.ctx.storage.sql.exec<TerminalReleaseRow>(
      `SELECT registration_id, registration_epoch_ms, seat_id, account_id,
              session_id, session_version, match_id, seed, release_phase, retry_attempt
         FROM match_terminal_release
        WHERE ? = 'coordinator-terminal-release:' || registration_id`,
      deadlineKey,
    ).toArray()[0];
  }

  private validateTerminalRelease(row: TerminalReleaseRow): void {
    if (
      !UUID_PATTERN.test(row.registration_id) ||
      !positiveInteger(row.registration_epoch_ms) ||
      !isSeatId(row.seat_id) ||
      !UUID_PATTERN.test(row.account_id) ||
      !UUID_PATTERN.test(row.session_id) ||
      !positiveInteger(row.session_version) ||
      // OLG-301: PvP matchId（"npc-"接頭辞を持たない）も許す。NPC専用の
      // reserveNpcMatch/releaseNpcMatch予約解放へ進むかどうかはretryTerminalRelease側で
      // NPC_MATCH_ID_PATTERNにより分岐するため、ここではmatchId自体の形式だけを検査する。
      !MATCH_ID_PATTERN.test(row.match_id) ||
      !validBattleSeed(row.seed) ||
      (row.release_phase !== TERMINAL_RELEASE_PHASE_UNREGISTER &&
        row.release_phase !== TERMINAL_RELEASE_PHASE_RESERVATION) ||
      !Number.isSafeInteger(row.retry_attempt) ||
      row.retry_attempt < 0
    ) {
      throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
    }
  }

  private async retryTerminalRelease(
    deadlineKey: string,
    coordinatorOverride?: NpcReservationReleasePort,
  ): Promise<boolean> {
    let release = this.terminalReleaseForDeadline(deadlineKey);
    if (!release) {
      this.ctx.storage.sql.exec(
        `DELETE FROM do_deadline WHERE deadline_key = ?`,
        deadlineKey,
      );
      return true;
    }
    this.validateTerminalRelease(release);
    const coordinator = coordinatorOverride ?? sessionCoordinatorStub(
      this.env,
      release.session_id,
    ) as NpcReservationReleasePort;

    if (release.release_phase === TERMINAL_RELEASE_PHASE_UNREGISTER) {
      try {
        const result = await coordinator.unregisterMatch({
          sessionId: release.session_id,
          sessionVersion: release.session_version,
          matchId: release.match_id,
          registrationId: release.registration_id,
          registrationEpochMs: release.registration_epoch_ms,
        });
        if (
          !plainObject(result) ||
          !hasExactKeys(result, ['state']) ||
          result.state !== 'acknowledged'
        ) {
          throw new Error('MATCH_REFERENCE_RELEASE_REJECTED');
        }
      } catch {
        await this.scheduleTerminalReleaseRetry(release);
        return false;
      }

      // OLG-301: PvP matchはSessionCoordinatorDOのNPC専用予約(reserveNpcMatch/
      // releaseNpcMatch)を使わない。UNREGISTER完了時点でこのseatのreleaseは完了とする
      // （NPC戦は従来通りRESERVATION phaseへ進み、無改修のまま下のreleaseNpcMatch呼び出しへ続く）。
      if (!NPC_MATCH_ID_PATTERN.test(release.match_id)) {
        this.clearTerminalRelease(release.registration_id);
        return true;
      }

      await this.ctx.storage.transaction(async (transaction) => {
        const changed = this.ctx.storage.sql.exec<{ release_phase: string }>(
          `UPDATE match_terminal_release
              SET release_phase = ?, retry_attempt = 0
            WHERE registration_id = ? AND release_phase = ?
            RETURNING release_phase`,
          TERMINAL_RELEASE_PHASE_RESERVATION,
          release!.registration_id,
          TERMINAL_RELEASE_PHASE_UNREGISTER,
        ).toArray();
        if (changed.length !== 1) {
          throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
        }
        this.ctx.storage.sql.exec(
          `UPDATE do_deadline SET due_at_ms = ? WHERE deadline_key = ?`,
          Date.now(),
          deadlineKey,
        );
        await this.ensureNextAlarmInTransaction(transaction);
      });
      release = this.terminalReleaseForDeadline(deadlineKey);
      if (!release) throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      this.validateTerminalRelease(release);
    }

    try {
      const result = await coordinator.releaseNpcMatch({
        sessionId: release.session_id,
        accountId: release.account_id,
        sessionVersion: release.session_version,
        matchId: release.match_id,
        seed: release.seed,
      });
      if (!plainObject(result) || !hasExactKeys(result, ['state'])) {
        throw new Error('MATCH_RESERVATION_RELEASE_REJECTED');
      }
      if (result.state === 'references_remain') {
        await this.scheduleTerminalReleaseRetry(release);
        return false;
      }
      if (
        result.state !== 'released' &&
        result.state !== 'missing' &&
        result.state !== 'conflict'
      ) {
        throw new Error('MATCH_RESERVATION_RELEASE_REJECTED');
      }
      this.clearTerminalRelease(release.registration_id);
      return true;
    } catch {
      await this.scheduleTerminalReleaseRetry(release);
      return false;
    }
  }

  private async scheduleTerminalReleaseRetry(release: TerminalReleaseRow): Promise<void> {
    const retryAttempt = release.retry_attempt + 1;
    const dueAtEpochMs = Date.now() + referenceCleanupRetryDelayMs(retryAttempt);
    await this.ctx.storage.transaction(async (transaction) => {
      const changed = this.ctx.storage.sql.exec<{ registration_id: string }>(
        `UPDATE match_terminal_release
            SET retry_attempt = ?
          WHERE registration_id = ? AND release_phase = ?
          RETURNING registration_id`,
        retryAttempt,
        release.registration_id,
        release.release_phase,
      ).toArray();
      if (changed.length !== 1) {
        throw new MatchBattleError('MATCH_BATTLE_STATE_INVALID');
      }
      this.ctx.storage.sql.exec(
        `UPDATE do_deadline SET due_at_ms = ? WHERE deadline_key = ?`,
        dueAtEpochMs,
        terminalReleaseDeadlineKey(release.registration_id),
      );
      await this.ensureNextAlarmInTransaction(transaction);
    });
  }

  private clearTerminalRelease(registrationId: string): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `DELETE FROM match_terminal_release WHERE registration_id = ?`,
        registrationId,
      );
      this.ctx.storage.sql.exec(
        `DELETE FROM do_deadline WHERE deadline_key = ?`,
        terminalReleaseDeadlineKey(registrationId),
      );
    });
  }

  private hasLocalAssignmentConflict(
    input: MatchSessionPrincipal & { seatId: MatchSeatId },
  ): boolean {
    const invalidation = this.ctx.storage.sql.exec<{ invalidated_version: number }>(
      `SELECT invalidated_version FROM match_session_invalidation WHERE session_id = ?`,
      input.sessionId,
    ).toArray()[0];
    if (invalidation && invalidation.invalidated_version > input.sessionVersion) return true;
    const duplicate = this.ctx.storage.sql.exec<{ found: number }>(
      `SELECT 1 AS found FROM match_seat_assignment
        WHERE (account_id = ? OR session_id = ?) AND seat_id <> ?
        LIMIT 1`,
      input.accountId,
      input.sessionId,
      input.seatId,
    ).toArray();
    if (duplicate.length > 0) return true;
    const current = this.ctx.storage.sql.exec<AssignmentRow>(
      `SELECT seat_id, account_id, session_id, session_version, assignment_version
         FROM match_seat_assignment WHERE seat_id = ?`,
      input.seatId,
    ).toArray()[0];
    return Boolean(
      (current?.session_id === input.sessionId && current.account_id !== input.accountId) ||
      (current?.session_id === input.sessionId &&
        current.account_id === input.accountId &&
        current.session_version > input.sessionVersion),
    );
  }

  private referenceWorkForSeat(seatId: MatchSeatId): ReferenceCleanupRow | undefined {
    return this.ctx.storage.sql.exec<ReferenceCleanupRow>(
      `SELECT registration_id, registration_epoch_ms, seat_id, account_id,
              session_id, session_version,
              match_id, work_kind, retry_attempt
         FROM match_reference_cleanup WHERE seat_id = ?`,
      seatId,
    ).toArray()[0];
  }

  private referenceWorkFromRow(row: ReferenceCleanupRow): MatchReferenceWork {
    if (!isSeatId(row.seat_id)) throw new TypeError('MATCH_REFERENCE_WORK_INVALID');
    return {
      seatId: row.seat_id,
      accountId: row.account_id,
      sessionId: row.session_id,
      sessionVersion: row.session_version,
      matchId: row.match_id,
      registrationId: row.registration_id,
      registrationEpochMs: row.registration_epoch_ms,
    };
  }

  private nextReferenceEpoch(): number {
    return this.ctx.storage.transactionSync(() => {
      const stored = this.ctx.storage.sql.exec<{ last_epoch_ms: number }>(
        `SELECT last_epoch_ms FROM match_reference_clock WHERE clock_key = 1`,
      ).toArray()[0]?.last_epoch_ms ?? 0;
      const next = Math.max(Date.now(), stored + 1);
      this.ctx.storage.sql.exec(
        `INSERT INTO match_reference_clock (clock_key, last_epoch_ms) VALUES (1, ?)
         ON CONFLICT(clock_key) DO UPDATE SET last_epoch_ms = excluded.last_epoch_ms`,
        next,
      );
      return next;
    });
  }

  private advanceReferenceEpoch(cancelledThroughEpochMs: number): void {
    if (!positiveInteger(cancelledThroughEpochMs)) {
      throw new TypeError('MATCH_REFERENCE_EPOCH_INVALID');
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO match_reference_clock (clock_key, last_epoch_ms) VALUES (1, ?)
       ON CONFLICT(clock_key) DO UPDATE SET
         last_epoch_ms = MAX(last_epoch_ms, excluded.last_epoch_ms)`,
      cancelledThroughEpochMs,
    );
  }

  private assignmentOwnsReference(reference: MatchReferenceWork): boolean {
    return this.ctx.storage.sql.exec<{ found: number }>(
      `SELECT 1 AS found FROM match_seat_assignment
        WHERE seat_id = ? AND account_id = ? AND session_id = ?
          AND session_version = ? AND coordinator_registration_id = ?
          AND coordinator_registration_epoch_ms = ?`,
      reference.seatId,
      reference.accountId,
      reference.sessionId,
      reference.sessionVersion,
      reference.registrationId,
      reference.registrationEpochMs,
    ).toArray().length === 1;
  }

  private async persistPendingReference(reference: MatchReferenceWork): Promise<void> {
    const dueAtEpochMs = Date.now() + REFERENCE_CLEANUP_RETRY_BASE_MS;
    await this.ctx.storage.transaction(async (transaction) => {
      this.ctx.storage.sql.exec(
        `INSERT INTO match_reference_cleanup (
           registration_id, registration_epoch_ms, seat_id, account_id,
           session_id, session_version,
           match_id, work_kind, retry_attempt
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending_assignment', 0)`,
        reference.registrationId,
        reference.registrationEpochMs,
        reference.seatId,
        reference.accountId,
        reference.sessionId,
        reference.sessionVersion,
        reference.matchId,
      );
      this.upsertReferenceDeadline(reference.registrationId, dueAtEpochMs);
      await this.ensureNextAlarmInTransaction(transaction);
    });
  }

  private async commitReferenceInstallation(
    transaction: DurableObjectTransaction,
    installed: MatchReferenceWork,
    displaced: MatchReferenceWork | null,
  ): Promise<void> {
    this.ctx.storage.sql.exec(
      `DELETE FROM match_reference_cleanup WHERE registration_id = ?`,
      installed.registrationId,
    );
    this.ctx.storage.sql.exec(
      `DELETE FROM do_deadline WHERE deadline_key = ?`,
      referenceCleanupDeadlineKey(installed.registrationId),
    );
    if (displaced) {
      this.ctx.storage.sql.exec(
        `INSERT INTO match_reference_cleanup (
           registration_id, registration_epoch_ms, seat_id, account_id,
           session_id, session_version,
           match_id, work_kind, retry_attempt
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'cleanup', 0)`,
        displaced.registrationId,
        displaced.registrationEpochMs,
        displaced.seatId,
        displaced.accountId,
        displaced.sessionId,
        displaced.sessionVersion,
        displaced.matchId,
      );
      this.upsertReferenceDeadline(
        displaced.registrationId,
        Date.now() + REFERENCE_CLEANUP_RETRY_BASE_MS,
      );
    }
    await this.ensureNextAlarmInTransaction(transaction);
  }

  private upsertReferenceDeadline(registrationId: string, dueAtEpochMs: number): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO do_deadline (deadline_key, deadline_kind, due_at_ms)
       VALUES (?, ?, ?)
       ON CONFLICT(deadline_key) DO UPDATE SET
         deadline_kind = excluded.deadline_kind,
         due_at_ms = MIN(do_deadline.due_at_ms, excluded.due_at_ms)`,
      referenceCleanupDeadlineKey(registrationId),
      REFERENCE_CLEANUP_DEADLINE_KIND,
      dueAtEpochMs,
    );
  }

  private async unregisterReference(
    reference: MatchReferenceWork,
    coordinator?: SessionCoordinatorPort,
  ): Promise<void> {
    try {
      const target = coordinator ?? sessionCoordinatorStub(this.env, reference.sessionId);
      await target.unregisterMatch({
        sessionId: reference.sessionId,
        sessionVersion: reference.sessionVersion,
        matchId: reference.matchId,
        registrationId: reference.registrationId,
        registrationEpochMs: reference.registrationEpochMs,
      });
      this.clearReferenceCleanup(reference.registrationId);
    } catch {
      await this.scheduleReferenceCleanup(reference);
    }
  }

  private clearReferenceCleanup(registrationId: string): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `DELETE FROM match_reference_cleanup WHERE registration_id = ?`,
        registrationId,
      );
      this.ctx.storage.sql.exec(
        `DELETE FROM do_deadline WHERE deadline_key = ?`,
        referenceCleanupDeadlineKey(registrationId),
      );
    });
  }

  private async scheduleReferenceCleanup(reference: MatchReferenceWork): Promise<void> {
    const dueAtEpochMs = Date.now() + REFERENCE_CLEANUP_RETRY_BASE_MS;
    await this.ctx.storage.transaction(async (transaction) => {
      this.ctx.storage.sql.exec(
        `INSERT INTO match_reference_cleanup (
           registration_id, registration_epoch_ms, seat_id, account_id,
           session_id, session_version,
           match_id, work_kind, retry_attempt
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'cleanup', 0)
         ON CONFLICT(registration_id) DO UPDATE SET
           registration_epoch_ms = excluded.registration_epoch_ms,
           seat_id = excluded.seat_id,
           account_id = excluded.account_id,
           session_id = excluded.session_id,
           session_version = excluded.session_version,
           match_id = excluded.match_id,
           work_kind = 'cleanup'`,
        reference.registrationId,
        reference.registrationEpochMs,
        reference.seatId,
        reference.accountId,
        reference.sessionId,
        reference.sessionVersion,
        reference.matchId,
      );
      this.upsertReferenceDeadline(reference.registrationId, dueAtEpochMs);
      await this.ensureNextAlarmInTransaction(transaction);
    });
  }

  private async retryReferenceCleanup(deadlineKey: string): Promise<boolean> {
    const cleanup = this.ctx.storage.sql.exec<ReferenceCleanupRow>(
      `SELECT registration_id, registration_epoch_ms, seat_id, account_id,
              session_id, session_version,
              match_id, work_kind, retry_attempt
         FROM match_reference_cleanup
        WHERE ? = 'coordinator-cleanup:' || registration_id`,
      deadlineKey,
    ).toArray()[0];
    if (!cleanup) {
      this.ctx.storage.sql.exec(
        `DELETE FROM do_deadline WHERE deadline_key = ?`,
        deadlineKey,
      );
      return true;
    }
    try {
      const coordinator = sessionCoordinatorStub(this.env, cleanup.session_id);
      await coordinator.unregisterMatch({
        sessionId: cleanup.session_id,
        sessionVersion: cleanup.session_version,
        matchId: cleanup.match_id,
        registrationId: cleanup.registration_id,
        registrationEpochMs: cleanup.registration_epoch_ms,
      });
      this.clearReferenceCleanup(cleanup.registration_id);
      return true;
    } catch {
      const retryAttempt = cleanup.retry_attempt + 1;
      const dueAtEpochMs = Date.now() + referenceCleanupRetryDelayMs(retryAttempt);
      await this.ctx.storage.transaction(async (transaction) => {
        this.ctx.storage.sql.exec(
          `UPDATE match_reference_cleanup
              SET retry_attempt = ?
            WHERE registration_id = ?`,
          retryAttempt,
          cleanup.registration_id,
        );
        this.ctx.storage.sql.exec(
          `UPDATE do_deadline SET due_at_ms = ? WHERE deadline_key = ?`,
          dueAtEpochMs,
          deadlineKey,
        );
        await this.ensureNextAlarmInTransaction(transaction);
      });
      return false;
    }
  }

  /** SQLite deadlineとruntime alarmを同一storage transactionで確定する。 */
  private async ensureNextAlarmInTransaction(
    transaction: DurableObjectTransaction,
  ): Promise<void> {
    const next = this.ctx.storage.sql.exec<{ due_at_ms: number | null }>(
      `SELECT MIN(due_at_ms) AS due_at_ms FROM do_deadline`,
    ).toArray()[0];
    if (!next || next.due_at_ms === null) return;
    const current = await transaction.getAlarm();
    if (current === null || next.due_at_ms < current) {
      await transaction.setAlarm(next.due_at_ms);
    }
  }

  /** 通常eventでは既存alarmを後ろへ動かさない。早く鳴るstale alarmは安全側。 */
  private async ensureNextAlarm(): Promise<void> {
    const next = this.ctx.storage.sql.exec<{ due_at_ms: number | null }>(
      `SELECT MIN(due_at_ms) AS due_at_ms FROM do_deadline`,
    ).toArray()[0];
    if (!next || next.due_at_ms === null) return;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || next.due_at_ms < current) {
      await this.ctx.storage.setAlarm(next.due_at_ms);
    }
  }

  /** alarm実行後だけ、処理済みdeadlineを除いた次の最小時刻へ付け替える。 */
  private async rescheduleAfterAlarm(): Promise<void> {
    const next = this.ctx.storage.sql.exec<{ due_at_ms: number | null }>(
      `SELECT MIN(due_at_ms) AS due_at_ms FROM do_deadline`,
    ).toArray()[0];
    if (!next || next.due_at_ms === null) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.setAlarm(next.due_at_ms);
  }
}
