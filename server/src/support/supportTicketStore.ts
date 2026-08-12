import { createDeadlineFetch } from '../http/deadlineFetch';
import {
  assertSessionStoreCredential,
  type SessionStoreCredential,
} from '../auth/supabaseSessionStore';

/**
 * OLG-406: 問い合わせ・意見の送信をDBへ書き込む入口、および管理画面キュー(一覧・状態遷移)。
 * `SupabaseSessionStore`と同じ形（PostgREST RPC・exact validators・fail-closed）に揃える。
 * migration: `server/migrations/20260811110000_support_tickets.sql`の`submit_support_ticket`、
 * `server/migrations/20260812100000_support_ticket_admin.sql`の`list_support_tickets`/
 * `update_support_ticket_status`。
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RECEIPT_ID_PATTERN = /^SUP-\d{8}-\d{6}$/;
const CATEGORIES = ['bug', 'rule', 'balance', 'ui', 'account', 'match_trade', 'request', 'other'];
const KINDS = ['response_required', 'feedback_only'];
const STATUSES = ['open', 'in_progress', 'resolved', 'closed'];
const MAX_RPC_RESPONSE_LENGTH = 4_096;
const MAX_DIAGNOSTICS_JSON_LENGTH = 4_096;
const MAX_NOTE_LENGTH = 500;
const MAX_ADMIN_LIST_LIMIT = 100;
// 管理画面一覧は最大100件×本文4000字を1回で返しうるため、submit系より大きい上限を別に持つ。
const MAX_ADMIN_LIST_RESPONSE_LENGTH = 1_048_576;

export type SupportTicketStoreErrorCode =
  | 'SUPPORT_TICKET_STORE_CONFIG_INVALID'
  | 'SUPPORT_TICKET_STORE_UNAVAILABLE'
  | 'SUPPORT_TICKET_STORE_RESPONSE_INVALID';

export class SupportTicketStoreError extends Error {
  constructor(public readonly code: SupportTicketStoreErrorCode) {
    super(code);
    this.name = 'SupportTicketStoreError';
  }
}

export interface SupportTicketSubmission {
  accountId: string;
  receiptId: string;
  category: string;
  kind: string;
  body: string;
  diagnostics: Record<string, unknown>;
  submittedAt: Date;
}

export type SupportTicketSubmitResult =
  | { state: 'created'; ticketId: string; receiptId: string; submittedAt: string }
  | { state: 'receipt_conflict' }
  | { state: 'invalid' };

export interface SupportTicketAdminSummary {
  ticketId: string;
  receiptId: string;
  category: string;
  kind: string;
  status: string;
  body: string;
  submittedAt: string;
}

export interface SupportTicketAdminListFilter {
  status?: string | null;
  beforeIsoTimestamp?: string | null;
  limit: number;
}

export type SupportTicketAdminStatusUpdateResult =
  | { state: 'updated'; ticketId: string; status: string }
  | { state: 'not_found' };

/**
 * OLG-406 残り: player側の返信スレッド閲覧・追記。playerは受付番号(receiptId)しか持たないため
 * accountId+receiptIdからticketIdを引く。他人のticketは`not_found`として返し(所有者不一致を
 * 別のエラーコードで区別しない)、receiptIdの実在を総当たりで探索されても情報を漏らさない。
 */
export type SupportTicketLookupResult =
  | { state: 'found'; ticketId: string }
  | { state: 'not_found' };

export interface SupportTicketStore {
  submitTicket(input: SupportTicketSubmission): Promise<SupportTicketSubmitResult>;
  listTickets(filter: SupportTicketAdminListFilter): Promise<SupportTicketAdminSummary[]>;
  updateTicketStatus(
    ticketId: string,
    status: string,
    note: string | null,
  ): Promise<SupportTicketAdminStatusUpdateResult>;
  findTicketIdByReceipt(accountId: string, receiptId: string): Promise<SupportTicketLookupResult>;
}

interface SupportTicketStoreDependencies {
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function inputUuid(value: string): string {
  if (!UUID_PATTERN.test(value)) throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_CONFIG_INVALID');
  return value;
}

function inputReceiptId(value: string): string {
  if (!RECEIPT_ID_PATTERN.test(value)) {
    throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_CONFIG_INVALID');
  }
  return value;
}

function inputCategory(value: string): string {
  if (!CATEGORIES.includes(value)) throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_CONFIG_INVALID');
  return value;
}

function inputKind(value: string): string {
  if (!KINDS.includes(value)) throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_CONFIG_INVALID');
  return value;
}

function inputBody(value: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 4_000) {
    throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_CONFIG_INVALID');
  }
  return value;
}

function inputDiagnostics(value: Record<string, unknown>): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_CONFIG_INVALID');
  }
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_CONFIG_INVALID');
  }
  if (json.length > MAX_DIAGNOSTICS_JSON_LENGTH) {
    throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_CONFIG_INVALID');
  }
  return value;
}

function inputIsoTimestamp(value: Date): string {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_CONFIG_INVALID');
  }
  return value.toISOString();
}

function inputStatus(value: string): string {
  if (!STATUSES.includes(value)) throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_CONFIG_INVALID');
  return value;
}

function inputOptionalStatus(value: string | null | undefined): string | null {
  if (value == null) return null;
  return inputStatus(value);
}

function inputOptionalIsoTimestamp(value: string | null | undefined): string | null {
  if (value == null) return null;
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_CONFIG_INVALID');
  }
  return value;
}

function inputListLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_ADMIN_LIST_LIMIT) {
    throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_CONFIG_INVALID');
  }
  return value;
}

function inputOptionalNote(value: string | null): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > MAX_NOTE_LENGTH) {
    throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_CONFIG_INVALID');
  }
  return value;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_RESPONSE_INVALID');
  }
  return value as Record<string, unknown>;
}

function responseUuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_RESPONSE_INVALID');
  }
  return value;
}

function responseReceiptId(value: unknown): string {
  if (typeof value !== 'string' || !RECEIPT_ID_PATTERN.test(value)) {
    throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_RESPONSE_INVALID');
  }
  return value;
}

function responseIsoTimestamp(value: unknown): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_RESPONSE_INVALID');
  }
  return value;
}

function responseEnum(value: unknown, allowed: readonly string[]): string {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_RESPONSE_INVALID');
  }
  return value;
}

function responseBody(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 4_000) {
    throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_RESPONSE_INVALID');
  }
  return value;
}

function responseTicketSummary(value: unknown): SupportTicketAdminSummary {
  const row = object(value);
  return {
    ticketId: responseUuid(row.ticket_id),
    receiptId: responseReceiptId(row.receipt_id),
    category: responseEnum(row.category, CATEGORIES),
    kind: responseEnum(row.kind, KINDS),
    status: responseEnum(row.status, STATUSES),
    body: responseBody(row.body),
    submittedAt: responseIsoTimestamp(row.submitted_at),
  };
}

function responseTicketSummaryArray(value: unknown): SupportTicketAdminSummary[] {
  if (!Array.isArray(value)) throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_RESPONSE_INVALID');
  return value.map(responseTicketSummary);
}

function normalizedUrl(credential: SessionStoreCredential): string {
  assertSessionStoreCredential(credential);
  return credential.supabaseUrl.replace(/\/$/u, '');
}

export class SupabaseSupportTicketStore implements SupportTicketStore {
  readonly #baseUrl: string;
  readonly #secretKey: string;
  readonly #fetch: typeof fetch;

  constructor(
    credential: SessionStoreCredential,
    dependencies: SupportTicketStoreDependencies = {},
  ) {
    try {
      this.#baseUrl = normalizedUrl(credential);
    } catch {
      throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_CONFIG_INVALID');
    }
    this.#secretKey = credential.secretKey;
    try {
      this.#fetch = createDeadlineFetch(dependencies.fetch ?? fetch, {
        timeoutMs: dependencies.timeoutMs ?? 10_000,
        signal: dependencies.signal,
      });
    } catch {
      throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_CONFIG_INVALID');
    }
  }

  async #rpc(
    name: string,
    body: Record<string, unknown>,
    maxResponseLength = MAX_RPC_RESPONSE_LENGTH,
  ): Promise<unknown> {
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
      throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_UNAVAILABLE');
    }

    const declaredLength = Number(response.headers.get('Content-Length'));
    if (Number.isFinite(declaredLength) && declaredLength > maxResponseLength) {
      throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_RESPONSE_INVALID');
    }
    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_UNAVAILABLE');
    }
    if (!response.ok) throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_UNAVAILABLE');
    if (text.length > maxResponseLength) {
      throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_RESPONSE_INVALID');
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_RESPONSE_INVALID');
    }
  }

  async submitTicket(input: SupportTicketSubmission): Promise<SupportTicketSubmitResult> {
    const value = object(
      await this.#rpc('submit_support_ticket', {
        p_account_id: inputUuid(input.accountId),
        p_receipt_id: inputReceiptId(input.receiptId),
        p_category: inputCategory(input.category),
        p_kind: inputKind(input.kind),
        p_body: inputBody(input.body),
        p_diagnostics: inputDiagnostics(input.diagnostics),
        p_submitted_at: inputIsoTimestamp(input.submittedAt),
      }),
    );
    if (value.state === 'receipt_conflict') return { state: 'receipt_conflict' };
    if (value.state === 'invalid') return { state: 'invalid' };
    if (value.state !== 'created') {
      throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_RESPONSE_INVALID');
    }
    return {
      state: 'created',
      ticketId: responseUuid(value.ticket_id),
      receiptId: responseReceiptId(value.receipt_id),
      submittedAt: responseIsoTimestamp(value.submitted_at),
    };
  }

  async listTickets(filter: SupportTicketAdminListFilter): Promise<SupportTicketAdminSummary[]> {
    const value = await this.#rpc(
      'list_support_tickets',
      {
        p_status: inputOptionalStatus(filter.status),
        p_before: inputOptionalIsoTimestamp(filter.beforeIsoTimestamp),
        p_limit: inputListLimit(filter.limit),
      },
      MAX_ADMIN_LIST_RESPONSE_LENGTH,
    );
    return responseTicketSummaryArray(value);
  }

  async updateTicketStatus(
    ticketId: string,
    status: string,
    note: string | null,
  ): Promise<SupportTicketAdminStatusUpdateResult> {
    const value = object(
      await this.#rpc('update_support_ticket_status', {
        p_ticket_id: inputUuid(ticketId),
        p_status: inputStatus(status),
        p_note: inputOptionalNote(note),
      }),
    );
    if (value.state === 'not_found') return { state: 'not_found' };
    if (value.state !== 'updated') {
      throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_RESPONSE_INVALID');
    }
    return {
      state: 'updated',
      ticketId: responseUuid(value.ticket_id),
      status: responseEnum(value.status, STATUSES),
    };
  }

  async findTicketIdByReceipt(
    accountId: string,
    receiptId: string,
  ): Promise<SupportTicketLookupResult> {
    const value = object(
      await this.#rpc('get_support_ticket_by_receipt', {
        p_account_id: inputUuid(accountId),
        p_receipt_id: inputReceiptId(receiptId),
      }),
    );
    if (value.state === 'not_found') return { state: 'not_found' };
    if (value.state !== 'found') {
      throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_RESPONSE_INVALID');
    }
    return { state: 'found', ticketId: responseUuid(value.ticket_id) };
  }
}
