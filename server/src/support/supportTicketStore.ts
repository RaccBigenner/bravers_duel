import { createDeadlineFetch } from '../http/deadlineFetch';
import {
  assertSessionStoreCredential,
  type SessionStoreCredential,
} from '../auth/supabaseSessionStore';

/**
 * OLG-406: 問い合わせ・意見の送信をDBへ書き込む入口。
 * `SupabaseSessionStore`と同じ形（PostgREST RPC・exact validators・fail-closed）に揃える。
 * migration: `server/migrations/20260811110000_support_tickets.sql`の`submit_support_ticket`。
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RECEIPT_ID_PATTERN = /^SUP-\d{8}-\d{6}$/;
const CATEGORIES = ['bug', 'rule', 'balance', 'ui', 'account', 'match_trade', 'request', 'other'];
const KINDS = ['response_required', 'feedback_only'];
const MAX_RPC_RESPONSE_LENGTH = 4_096;
const MAX_DIAGNOSTICS_JSON_LENGTH = 4_096;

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

export interface SupportTicketStore {
  submitTicket(input: SupportTicketSubmission): Promise<SupportTicketSubmitResult>;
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
      throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_UNAVAILABLE');
    }

    const declaredLength = Number(response.headers.get('Content-Length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RPC_RESPONSE_LENGTH) {
      throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_RESPONSE_INVALID');
    }
    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_UNAVAILABLE');
    }
    if (!response.ok) throw new SupportTicketStoreError('SUPPORT_TICKET_STORE_UNAVAILABLE');
    if (text.length > MAX_RPC_RESPONSE_LENGTH) {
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
}
