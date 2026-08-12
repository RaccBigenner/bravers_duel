import { createDeadlineFetch } from '../http/deadlineFetch';
import { assertSessionStoreCredential, type SessionStoreCredential } from '../auth/supabaseSessionStore';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PRINTING_ID_PATTERN = /^[1-9][0-9]*-[A-Z][0-9]{3}-[A-Z]{1,3}$/;
const ORACLE_ID_PATTERN = /^[1-9][0-9]*-[A-Z][0-9]{3}$/;
const CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const FINISH_PATTERN = /^[A-Z][A-Z0-9_]{0,31}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_RPC_RESPONSE_LENGTH = 32_768;

export type CardInstanceOwnerType = 'ACCOUNT' | 'SYSTEM_SHOP';
export type CardInstanceActorType = 'SYSTEM' | 'ACCOUNT';
export type CardInstanceState =
  | 'AVAILABLE'
  | 'TRADE_ESCROW'
  | 'MATCH_LOCKED'
  | 'SYSTEM_STOCK'
  | 'SYSTEM_STOCK_ARCHIVE'
  | 'FROZEN'
  | 'REVOKED';

export interface IssueCardInstanceInput {
  instanceId: string;
  printingId: string;
  ownerType: CardInstanceOwnerType;
  ownerAccountId: string | null;
  state: CardInstanceState;
  finish: string;
  obtainedVia: string;
  obtainedReferenceId: string;
  actorType: CardInstanceActorType;
  reason: string;
  referenceType: string;
  referenceId: string;
}

export interface IssueCardInstanceResult {
  outcome: 'issued' | 'replay';
  instanceId: string;
  publicSerialNo: number;
  version: number;
}

export interface TransferCardInstanceInput {
  instanceId: string;
  expectedOwnerType: CardInstanceOwnerType;
  expectedOwnerAccountId: string | null;
  expectedState: CardInstanceState;
  toOwnerType: CardInstanceOwnerType;
  toOwnerAccountId: string | null;
  toState: CardInstanceState;
  actorType: CardInstanceActorType;
  reason: string;
  referenceType: string;
  referenceId: string;
}

export type TransferCardInstanceResult =
  | {
      outcome: 'transferred' | 'replay';
      instanceId: string;
      ownerType: CardInstanceOwnerType;
      ownerAccountId: string | null;
      instanceState: CardInstanceState;
      version: number;
      eventId: number;
    }
  | {
      outcome: 'state_mismatch';
      instanceId: string;
      ownerType: CardInstanceOwnerType;
      ownerAccountId: string | null;
      instanceState: CardInstanceState;
      version: number;
    };

export interface RecordBpTransactionInput {
  accountId: string;
  delta: number;
  reason: string;
  referenceType: string;
  referenceId: string;
  idempotencyKey: string;
}

export type RecordBpTransactionResult =
  | { outcome: 'recorded' | 'replay'; transactionId: number; balanceAfter: number }
  | { outcome: 'insufficient_balance'; balance: number };

// OLG-202: 初回無償starterの請求権をaccount単位で1回だけ確定する。
// 実際のcard_instance発行はこの外(server/src/ledger/starterIssuance.ts)でissueCardInstanceを
// starterの中身の枚数分だけ呼ぶ。ここではその一連の発行が初回無償の1回であることだけを保証する。
export interface ClaimFreeStarterInput {
  accountId: string;
  starterId: string;
  starterVersion: number;
  referenceId: string;
}

export interface ClaimFreeStarterResult {
  outcome: 'claimed' | 'replay' | 'already_claimed';
  starterId: string;
  starterVersion: number;
  referenceId: string;
}

// OLG-204: booster開封の天井(pity) counterと抽選結果を、実際の乱数を引く前後の2段で確定する。
// reservePackOrder: 今のpity counterを読み、この注文がNORMAL/PITYのどちらかを固定するだけで、
// counterそのものはまだ動かさない(何が出るかがまだ決まっていないため)。
// finalizePackOrder: 呼び出し側がengineのdrawBoosterPack()で実際に引いた結果を渡し、
// reserve時点のcounterのままなら(compare-and-set)結果とcounterを確定する。
export interface ReservePackOrderInput {
  accountId: string;
  idempotencyKey: string;
  referenceId: string;
  packDefinitionId: string;
  packDefinitionVersion: number;
  pityThreshold: number;
}

export type ReservePackOrderResult =
  | { outcome: 'reserved' | 'active_replay'; referenceId: string; pityState: 'NORMAL' | 'PITY'; pityCounterBefore: number }
  | {
      outcome: 'replay';
      referenceId: string;
      pityState: 'NORMAL' | 'PITY';
      pityCounterBefore: number;
      drawnPrintingIds: string[];
      pityCounterAfter: number;
    };

export interface FinalizePackOrderInput {
  accountId: string;
  referenceId: string;
  drawnPrintingIds: string[];
  pityCounterAfter: number;
}

export type FinalizePackOrderResult =
  | { outcome: 'finalized' | 'replay'; pityState: 'NORMAL' | 'PITY'; drawnPrintingIds: string[]; pityCounterAfter: number }
  | { outcome: 'stale_pity_state' };

// OLG-208: NPC固定買取。card_instance移転+BP付与+日次上限判定を単一transactionで確定する
// (排出テーブルのような外部乱数を挟まないため、booster/starterのreserve→finalizeの2段構えは不要)。
export interface SellCardInstanceToNpcInput {
  accountId: string;
  printingId: string;
  oracleId: string;
  priceBp: number;
  referenceId: string;
  idempotencyKey: string;
  accountDailyCapBp: number;
  accountDailyOracleCap: number;
  globalDailyCapBp: number;
}

export type SellCardInstanceToNpcResult =
  | { outcome: 'settled' | 'replay'; instanceId: string; balanceAfter: number }
  | { outcome: 'no_sellable_instance' }
  | { outcome: 'account_daily_cap_exceeded'; remainingBp: number }
  | { outcome: 'account_oracle_cap_exceeded'; soldToday: number }
  | { outcome: 'global_daily_cap_exceeded' };

// OLG-209/210: NPCシングル購入。card_instance移転+BP減算+7日窓の買い占め上限判定を
// 単一transactionで確定する(売却側と対称、外部乱数を挟まないため2段構えは不要)。
export interface BuyCardInstanceFromNpcInput {
  accountId: string;
  printingId: string;
  oracleId: string;
  priceBp: number;
  referenceId: string;
  idempotencyKey: string;
  accountOracleWindowDays: number;
  accountOracleCap: number;
}

export type BuyCardInstanceFromNpcResult =
  | { outcome: 'settled' | 'replay'; instanceId: string; balanceAfter: number }
  | { outcome: 'no_stock' }
  | { outcome: 'account_oracle_purchase_cap_exceeded'; boughtRecently: number }
  | { outcome: 'insufficient_balance'; balance: number };

// OLG-209残り: SYSTEM_SEED batch・日次SELLABLE/ARCHIVE振り分けの「何を・誰が・なぜ」を残す
// 汎用監査ログ(server/migrations/20260812110000_npc_stock_seed_archive.sql)。
// reference_type+reference_idが同じ再送はreplay、内容が食い違えば例外(fail closed)。
export interface RecordAdminAuditLogInput {
  action: string;
  actor: string;
  reason: string;
  referenceType: string;
  referenceId: string;
  detail: Record<string, unknown>;
}

export type RecordAdminAuditLogResult = { outcome: 'recorded' | 'replay'; auditId: number };

// OLG-209残り: 毎日04:00 JST日次振り分け(runDailyStockAdjustment、npcStockOps.ts)は
// sellable/archiveの実個体一覧を「受け取るだけ」で自分では引かない設計のため、
// ここでDBから引く専用の読み取り専用query(record_admin_audit_logと同じくRPC経由のみ、
// Data APIから直接card_instanceを読める権限はservice_roleにも与えない)。
export interface ListNpcStockInstancesInput {
  printingId: string;
}

export interface NpcStockInstanceRef {
  instanceId: string;
  /** epoch ms。SYSTEM_STOCK/SYSTEM_STOCK_ARCHIVEへ遷移した直近ownership_eventのcreated_at */
  enteredStockAt: number;
}

export interface ListNpcStockInstancesResult {
  sellable: NpcStockInstanceRef[];
  archive: NpcStockInstanceRef[];
}

export interface OwnershipBpLedgerStore {
  issueCardInstance(input: IssueCardInstanceInput): Promise<IssueCardInstanceResult>;
  transferCardInstance(input: TransferCardInstanceInput): Promise<TransferCardInstanceResult>;
  recordBpTransaction(input: RecordBpTransactionInput): Promise<RecordBpTransactionResult>;
  claimFreeStarter(input: ClaimFreeStarterInput): Promise<ClaimFreeStarterResult>;
  reservePackOrder(input: ReservePackOrderInput): Promise<ReservePackOrderResult>;
  finalizePackOrder(input: FinalizePackOrderInput): Promise<FinalizePackOrderResult>;
  sellCardInstanceToNpc(input: SellCardInstanceToNpcInput): Promise<SellCardInstanceToNpcResult>;
  buyCardInstanceFromNpc(input: BuyCardInstanceFromNpcInput): Promise<BuyCardInstanceFromNpcResult>;
  recordAdminAuditLog(input: RecordAdminAuditLogInput): Promise<RecordAdminAuditLogResult>;
  listNpcStockInstances(input: ListNpcStockInstancesInput): Promise<ListNpcStockInstancesResult>;
}

export type OwnershipBpLedgerErrorCode =
  | 'OWNERSHIP_BP_LEDGER_CONFIG_INVALID'
  | 'OWNERSHIP_BP_LEDGER_UNAVAILABLE'
  | 'OWNERSHIP_BP_LEDGER_RESPONSE_INVALID';

export class OwnershipBpLedgerError extends Error {
  constructor(public readonly code: OwnershipBpLedgerErrorCode) {
    super(code);
    this.name = 'OwnershipBpLedgerError';
  }
}

interface OwnershipBpLedgerStoreDependencies {
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function uuid(value: string): string {
  if (!UUID_PATTERN.test(value)) throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_CONFIG_INVALID');
  return value;
}

function nullableUuid(value: string | null): string | null {
  if (value === null) return null;
  return uuid(value);
}

function printingId(value: string): string {
  if (!PRINTING_ID_PATTERN.test(value)) {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_CONFIG_INVALID');
  }
  return value;
}

function oracleId(value: string): string {
  if (!ORACLE_ID_PATTERN.test(value)) {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_CONFIG_INVALID');
  }
  return value;
}

function code(value: string): string {
  if (!CODE_PATTERN.test(value)) throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_CONFIG_INVALID');
  return value;
}

function finish(value: string): string {
  if (!FINISH_PATTERN.test(value)) throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_CONFIG_INVALID');
  return value;
}

function boundedText(value: string, max: number): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > max) {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_CONFIG_INVALID');
  }
  return value;
}

function jsonObject(value: Record<string, unknown>): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_CONFIG_INVALID');
  }
  return value;
}

function idempotencyKey(value: string): string {
  if (!IDEMPOTENCY_KEY_PATTERN.test(value)) {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_CONFIG_INVALID');
  }
  return value;
}

function safeDelta(value: number): number {
  if (!Number.isSafeInteger(value) || value === 0) {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_CONFIG_INVALID');
  }
  return value;
}

function positiveInteger(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_CONFIG_INVALID');
  }
  return value;
}

function nonNegativeInteger(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_CONFIG_INVALID');
  }
  return value;
}

function printingIdArray(value: string[]): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_CONFIG_INVALID');
  }
  return value.map((entry) => printingId(entry));
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
  }
  return value as Record<string, unknown>;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
  }
  return value;
}

function responseTimestampMs(value: unknown): number {
  if (typeof value !== 'string') {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
  }
  return ms;
}

function responseUuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
  }
  return value;
}

function responseNonNegativeInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
  }
  return Number(value);
}

function responsePositiveInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
  }
  return Number(value);
}

function responseOwnerType(value: unknown): CardInstanceOwnerType {
  if (value !== 'ACCOUNT' && value !== 'SYSTEM_SHOP') {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
  }
  return value;
}

const CARD_INSTANCE_STATES: readonly CardInstanceState[] = [
  'AVAILABLE',
  'TRADE_ESCROW',
  'MATCH_LOCKED',
  'SYSTEM_STOCK',
  'SYSTEM_STOCK_ARCHIVE',
  'FROZEN',
  'REVOKED',
];

function responseInstanceState(value: unknown): CardInstanceState {
  if (typeof value !== 'string' || !CARD_INSTANCE_STATES.includes(value as CardInstanceState)) {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
  }
  return value as CardInstanceState;
}

function responseNullableAccountId(value: unknown): string | null {
  if (value === null) return null;
  return responseUuid(value);
}

function responseCode(value: unknown): string {
  if (typeof value !== 'string' || !CODE_PATTERN.test(value)) {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
  }
  return value;
}

function responseBoundedText(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > max) {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
  }
  return value;
}

function responsePityState(value: unknown): 'NORMAL' | 'PITY' {
  if (value !== 'NORMAL' && value !== 'PITY') {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
  }
  return value;
}

function responsePrintingIdArray(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) {
    throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
  }
  return value.map((entry) => {
    if (typeof entry !== 'string' || !PRINTING_ID_PATTERN.test(entry)) {
      throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
    }
    return entry;
  });
}

export class SupabaseOwnershipBpLedgerStore implements OwnershipBpLedgerStore {
  readonly #baseUrl: string;
  readonly #secretKey: string;
  readonly #fetch: typeof fetch;

  constructor(
    credential: SessionStoreCredential,
    dependencies: OwnershipBpLedgerStoreDependencies = {},
  ) {
    try {
      assertSessionStoreCredential(credential);
    } catch {
      throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_CONFIG_INVALID');
    }
    this.#baseUrl = credential.supabaseUrl.replace(/\/$/u, '');
    this.#secretKey = credential.secretKey;
    try {
      this.#fetch = createDeadlineFetch(dependencies.fetch ?? fetch, {
        timeoutMs: dependencies.timeoutMs ?? 10_000,
        signal: dependencies.signal,
      });
    } catch {
      throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_CONFIG_INVALID');
    }
  }

  async #rpc(name: string, body: Record<string, unknown>): Promise<unknown> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          apikey: this.#secretKey,
          Authorization: `Bearer ${this.#secretKey}`,
        },
        body: JSON.stringify(body),
      });
    } catch {
      throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_UNAVAILABLE');
    }

    const declaredLength = Number(response.headers.get('Content-Length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RPC_RESPONSE_LENGTH) {
      throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
    }
    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_UNAVAILABLE');
    }
    if (!response.ok) throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_UNAVAILABLE');
    if (text.length > MAX_RPC_RESPONSE_LENGTH) {
      throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
    }
  }

  async issueCardInstance(input: IssueCardInstanceInput): Promise<IssueCardInstanceResult> {
    if (
      (input.ownerType === 'ACCOUNT') !== (input.ownerAccountId !== null) ||
      (input.ownerType !== 'ACCOUNT' && input.ownerType !== 'SYSTEM_SHOP')
    ) {
      throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_CONFIG_INVALID');
    }
    const value = object(
      await this.#rpc('issue_card_instance', {
        p_instance_id: uuid(input.instanceId),
        p_printing_id: printingId(input.printingId),
        p_owner_type: input.ownerType,
        p_owner_account_id: nullableUuid(input.ownerAccountId),
        p_state: input.state,
        p_finish: finish(input.finish),
        p_obtained_via: code(input.obtainedVia),
        p_obtained_reference_id: boundedText(input.obtainedReferenceId, 128),
        p_actor_type: input.actorType,
        p_reason: code(input.reason),
        p_reference_type: code(input.referenceType),
        p_reference_id: boundedText(input.referenceId, 128),
      }),
    );
    if (value.state !== 'issued' && value.state !== 'replay') {
      throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
    }
    return {
      outcome: value.state,
      instanceId: responseUuid(value.instance_id),
      publicSerialNo: responsePositiveInteger(value.public_serial_no),
      version: responsePositiveInteger(value.version),
    };
  }

  async transferCardInstance(
    input: TransferCardInstanceInput,
  ): Promise<TransferCardInstanceResult> {
    if (
      (input.expectedOwnerType === 'ACCOUNT') !== (input.expectedOwnerAccountId !== null) ||
      (input.toOwnerType === 'ACCOUNT') !== (input.toOwnerAccountId !== null)
    ) {
      throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_CONFIG_INVALID');
    }
    const value = object(
      await this.#rpc('transfer_card_instance', {
        p_instance_id: uuid(input.instanceId),
        p_expected_owner_type: input.expectedOwnerType,
        p_expected_owner_account_id: nullableUuid(input.expectedOwnerAccountId),
        p_expected_state: input.expectedState,
        p_to_owner_type: input.toOwnerType,
        p_to_owner_account_id: nullableUuid(input.toOwnerAccountId),
        p_to_state: input.toState,
        p_actor_type: input.actorType,
        p_reason: code(input.reason),
        p_reference_type: code(input.referenceType),
        p_reference_id: boundedText(input.referenceId, 128),
      }),
    );
    if (value.state !== 'transferred' && value.state !== 'replay' && value.state !== 'state_mismatch') {
      throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
    }
    const base = {
      instanceId: responseUuid(value.instance_id),
      ownerType: responseOwnerType(value.owner_type),
      ownerAccountId: responseNullableAccountId(value.owner_account_id),
      instanceState: responseInstanceState(value.instance_state),
      version: responsePositiveInteger(value.version),
    };
    if (value.state === 'state_mismatch') {
      return { outcome: 'state_mismatch', ...base };
    }
    return {
      outcome: value.state,
      ...base,
      eventId: responsePositiveInteger(value.event_id),
    };
  }

  async recordBpTransaction(input: RecordBpTransactionInput): Promise<RecordBpTransactionResult> {
    const value = object(
      await this.#rpc('record_bp_transaction', {
        p_account_id: uuid(input.accountId),
        p_delta: safeDelta(input.delta),
        p_reason: code(input.reason),
        p_reference_type: code(input.referenceType),
        p_reference_id: boundedText(input.referenceId, 128),
        p_idempotency_key: idempotencyKey(input.idempotencyKey),
      }),
    );
    if (value.state === 'insufficient_balance') {
      return { outcome: 'insufficient_balance', balance: responseNonNegativeInteger(value.balance) };
    }
    if (value.state !== 'recorded' && value.state !== 'replay') {
      throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
    }
    return {
      outcome: value.state,
      transactionId: responsePositiveInteger(value.transaction_id),
      balanceAfter: responseNonNegativeInteger(value.balance_after),
    };
  }

  async claimFreeStarter(input: ClaimFreeStarterInput): Promise<ClaimFreeStarterResult> {
    const value = object(
      await this.#rpc('claim_free_starter', {
        p_account_id: uuid(input.accountId),
        p_starter_id: code(input.starterId),
        p_starter_version: positiveInteger(input.starterVersion),
        p_reference_id: boundedText(input.referenceId, 128),
      }),
    );
    if (value.state !== 'claimed' && value.state !== 'replay' && value.state !== 'already_claimed') {
      throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
    }
    return {
      outcome: value.state,
      starterId: responseCode(value.starter_id),
      starterVersion: responsePositiveInteger(value.starter_version),
      referenceId: responseBoundedText(value.reference_id, 128),
    };
  }

  async reservePackOrder(input: ReservePackOrderInput): Promise<ReservePackOrderResult> {
    const value = object(
      await this.#rpc('reserve_pack_order', {
        p_account_id: uuid(input.accountId),
        p_idempotency_key: idempotencyKey(input.idempotencyKey),
        p_reference_id: boundedText(input.referenceId, 128),
        p_pack_definition_id: code(input.packDefinitionId),
        p_pack_definition_version: positiveInteger(input.packDefinitionVersion),
        p_pity_threshold: positiveInteger(input.pityThreshold),
      }),
    );
    if (value.state !== 'reserved' && value.state !== 'active_replay' && value.state !== 'replay') {
      throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
    }
    const base = {
      referenceId: responseBoundedText(value.reference_id, 128),
      pityState: responsePityState(value.pity_state),
      pityCounterBefore: responseNonNegativeInteger(value.pity_counter_before),
    };
    if (value.state === 'replay') {
      return {
        outcome: 'replay',
        ...base,
        drawnPrintingIds: responsePrintingIdArray(value.drawn_printing_ids),
        pityCounterAfter: responseNonNegativeInteger(value.pity_counter_after),
      };
    }
    return { outcome: value.state, ...base };
  }

  async finalizePackOrder(input: FinalizePackOrderInput): Promise<FinalizePackOrderResult> {
    const value = object(
      await this.#rpc('finalize_pack_order', {
        p_account_id: uuid(input.accountId),
        p_reference_id: boundedText(input.referenceId, 128),
        p_drawn_printing_ids: printingIdArray(input.drawnPrintingIds),
        p_pity_counter_after: nonNegativeInteger(input.pityCounterAfter),
      }),
    );
    if (value.state === 'stale_pity_state') {
      return { outcome: 'stale_pity_state' };
    }
    if (value.state !== 'finalized' && value.state !== 'replay') {
      throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
    }
    return {
      outcome: value.state,
      pityState: responsePityState(value.pity_state),
      drawnPrintingIds: responsePrintingIdArray(value.drawn_printing_ids),
      pityCounterAfter: responseNonNegativeInteger(value.pity_counter_after),
    };
  }

  async sellCardInstanceToNpc(
    input: SellCardInstanceToNpcInput,
  ): Promise<SellCardInstanceToNpcResult> {
    const value = object(
      await this.#rpc('sell_card_instance_to_npc', {
        p_account_id: uuid(input.accountId),
        p_printing_id: printingId(input.printingId),
        p_oracle_id: oracleId(input.oracleId),
        p_price_bp: positiveInteger(input.priceBp),
        p_reference_id: boundedText(input.referenceId, 128),
        p_idempotency_key: idempotencyKey(input.idempotencyKey),
        p_account_daily_cap_bp: positiveInteger(input.accountDailyCapBp),
        p_account_daily_oracle_cap: positiveInteger(input.accountDailyOracleCap),
        p_global_daily_cap_bp: positiveInteger(input.globalDailyCapBp),
      }),
    );
    if (value.state === 'no_sellable_instance' || value.state === 'global_daily_cap_exceeded') {
      return { outcome: value.state };
    }
    if (value.state === 'account_daily_cap_exceeded') {
      return { outcome: 'account_daily_cap_exceeded', remainingBp: responseNonNegativeInteger(value.remaining_bp) };
    }
    if (value.state === 'account_oracle_cap_exceeded') {
      return {
        outcome: 'account_oracle_cap_exceeded',
        soldToday: responseNonNegativeInteger(value.sold_today),
      };
    }
    if (value.state !== 'settled' && value.state !== 'replay') {
      throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
    }
    return {
      outcome: value.state,
      instanceId: responseUuid(value.instance_id),
      balanceAfter: responseNonNegativeInteger(value.balance_after),
    };
  }

  async buyCardInstanceFromNpc(
    input: BuyCardInstanceFromNpcInput,
  ): Promise<BuyCardInstanceFromNpcResult> {
    const value = object(
      await this.#rpc('buy_card_instance_from_npc', {
        p_account_id: uuid(input.accountId),
        p_printing_id: printingId(input.printingId),
        p_oracle_id: oracleId(input.oracleId),
        p_price_bp: positiveInteger(input.priceBp),
        p_reference_id: boundedText(input.referenceId, 128),
        p_idempotency_key: idempotencyKey(input.idempotencyKey),
        p_account_oracle_window_days: positiveInteger(input.accountOracleWindowDays),
        p_account_oracle_cap: positiveInteger(input.accountOracleCap),
      }),
    );
    if (value.state === 'no_stock') {
      return { outcome: 'no_stock' };
    }
    if (value.state === 'account_oracle_purchase_cap_exceeded') {
      return {
        outcome: 'account_oracle_purchase_cap_exceeded',
        boughtRecently: responseNonNegativeInteger(value.bought_recently),
      };
    }
    if (value.state === 'insufficient_balance') {
      return { outcome: 'insufficient_balance', balance: responseNonNegativeInteger(value.balance) };
    }
    if (value.state !== 'settled' && value.state !== 'replay') {
      throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
    }
    return {
      outcome: value.state,
      instanceId: responseUuid(value.instance_id),
      balanceAfter: responseNonNegativeInteger(value.balance_after),
    };
  }

  async recordAdminAuditLog(input: RecordAdminAuditLogInput): Promise<RecordAdminAuditLogResult> {
    const value = object(
      await this.#rpc('record_admin_audit_log', {
        p_action: code(input.action),
        p_actor: boundedText(input.actor, 128),
        p_reason: boundedText(input.reason, 1000),
        p_reference_type: code(input.referenceType),
        p_reference_id: boundedText(input.referenceId, 128),
        p_detail: jsonObject(input.detail),
      }),
    );
    if (value.state !== 'recorded' && value.state !== 'replay') {
      throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
    }
    return { outcome: value.state, auditId: responsePositiveInteger(value.audit_id) };
  }

  async listNpcStockInstances(
    input: ListNpcStockInstancesInput,
  ): Promise<ListNpcStockInstancesResult> {
    const rows = array(
      await this.#rpc('list_npc_stock_instances', {
        p_printing_id: printingId(input.printingId),
      }),
    );
    const sellable: NpcStockInstanceRef[] = [];
    const archive: NpcStockInstanceRef[] = [];
    for (const row of rows) {
      const entry = object(row);
      const ref: NpcStockInstanceRef = {
        instanceId: responseUuid(entry.instance_id),
        enteredStockAt: responseTimestampMs(entry.entered_at),
      };
      const state = responseInstanceState(entry.state);
      if (state === 'SYSTEM_STOCK') {
        sellable.push(ref);
      } else if (state === 'SYSTEM_STOCK_ARCHIVE') {
        archive.push(ref);
      } else {
        throw new OwnershipBpLedgerError('OWNERSHIP_BP_LEDGER_RESPONSE_INVALID');
      }
    }
    return { sellable, archive };
  }
}
