import { createDeadlineFetch } from '../http/deadlineFetch';
import {
  assertSessionStoreCredential,
  type SessionStoreCredential,
} from '../auth/supabaseSessionStore';

/**
 * OLG-406 残り: 返信スレッド(support_message)のDB書き込み・一覧取得。
 * `supportTicketStore.ts`と同じ形（PostgREST RPC・exact validators・fail-closed）に揃える。
 * migration: `server/migrations/20260812140000_support_ticket_messages.sql`の
 * `list_support_messages`/`submit_support_message`。
 * この増分では呼び出し元(`supportAdminAccessController.ts`)が常に`sender: 'admin'`を渡す。
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SENDERS = ['admin', 'player'] as const;
const MAX_RPC_RESPONSE_LENGTH = 4_096;
// 一覧は複数メッセージ(最大2000字/件)を1回で返しうるため、送信系より大きい上限を別に持つ
// (support_ticket admin listと同じ理由)。
const MAX_LIST_RESPONSE_LENGTH = 262_144;

export type SupportMessageStoreErrorCode =
  | 'SUPPORT_MESSAGE_STORE_CONFIG_INVALID'
  | 'SUPPORT_MESSAGE_STORE_UNAVAILABLE'
  | 'SUPPORT_MESSAGE_STORE_RESPONSE_INVALID';

export class SupportMessageStoreError extends Error {
  constructor(public readonly code: SupportMessageStoreErrorCode) {
    super(code);
    this.name = 'SupportMessageStoreError';
  }
}

export interface SupportMessageSummary {
  messageId: string;
  sender: (typeof SENDERS)[number];
  body: string;
  createdAt: string;
}

export type SupportMessageListResult =
  | { state: 'ok'; messages: SupportMessageSummary[] }
  | { state: 'not_found' };

export type SupportMessagePostResult =
  | { state: 'created'; message: SupportMessageSummary }
  | { state: 'not_found' };

export interface SupportMessageStore {
  listMessages(ticketId: string): Promise<SupportMessageListResult>;
  postMessage(
    ticketId: string,
    sender: (typeof SENDERS)[number],
    body: string,
  ): Promise<SupportMessagePostResult>;
}

interface SupportMessageStoreDependencies {
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function inputUuid(value: string): string {
  if (!UUID_PATTERN.test(value)) throw new SupportMessageStoreError('SUPPORT_MESSAGE_STORE_CONFIG_INVALID');
  return value;
}

function inputSender(value: string): string {
  if (!(SENDERS as readonly string[]).includes(value)) {
    throw new SupportMessageStoreError('SUPPORT_MESSAGE_STORE_CONFIG_INVALID');
  }
  return value;
}

function inputBody(value: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 2_000) {
    throw new SupportMessageStoreError('SUPPORT_MESSAGE_STORE_CONFIG_INVALID');
  }
  return value;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SupportMessageStoreError('SUPPORT_MESSAGE_STORE_RESPONSE_INVALID');
  }
  return value as Record<string, unknown>;
}

function responseMessageId(value: unknown): string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) return value;
  throw new SupportMessageStoreError('SUPPORT_MESSAGE_STORE_RESPONSE_INVALID');
}

function responseSender(value: unknown): (typeof SENDERS)[number] {
  if (typeof value !== 'string' || !(SENDERS as readonly string[]).includes(value)) {
    throw new SupportMessageStoreError('SUPPORT_MESSAGE_STORE_RESPONSE_INVALID');
  }
  return value as (typeof SENDERS)[number];
}

function responseBody(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 2_000) {
    throw new SupportMessageStoreError('SUPPORT_MESSAGE_STORE_RESPONSE_INVALID');
  }
  return value;
}

function responseIsoTimestamp(value: unknown): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new SupportMessageStoreError('SUPPORT_MESSAGE_STORE_RESPONSE_INVALID');
  }
  return value;
}

function responseMessageSummary(value: unknown): SupportMessageSummary {
  const row = object(value);
  return {
    messageId: responseMessageId(row.message_id),
    sender: responseSender(row.sender),
    body: responseBody(row.body),
    createdAt: responseIsoTimestamp(row.created_at),
  };
}

function normalizedUrl(credential: SessionStoreCredential): string {
  assertSessionStoreCredential(credential);
  return credential.supabaseUrl.replace(/\/$/u, '');
}

export class SupabaseSupportMessageStore implements SupportMessageStore {
  readonly #baseUrl: string;
  readonly #secretKey: string;
  readonly #fetch: typeof fetch;

  constructor(
    credential: SessionStoreCredential,
    dependencies: SupportMessageStoreDependencies = {},
  ) {
    try {
      this.#baseUrl = normalizedUrl(credential);
    } catch {
      throw new SupportMessageStoreError('SUPPORT_MESSAGE_STORE_CONFIG_INVALID');
    }
    this.#secretKey = credential.secretKey;
    try {
      this.#fetch = createDeadlineFetch(dependencies.fetch ?? fetch, {
        timeoutMs: dependencies.timeoutMs ?? 10_000,
        signal: dependencies.signal,
      });
    } catch {
      throw new SupportMessageStoreError('SUPPORT_MESSAGE_STORE_CONFIG_INVALID');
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
      throw new SupportMessageStoreError('SUPPORT_MESSAGE_STORE_UNAVAILABLE');
    }

    const declaredLength = Number(response.headers.get('Content-Length'));
    if (Number.isFinite(declaredLength) && declaredLength > maxResponseLength) {
      throw new SupportMessageStoreError('SUPPORT_MESSAGE_STORE_RESPONSE_INVALID');
    }
    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new SupportMessageStoreError('SUPPORT_MESSAGE_STORE_UNAVAILABLE');
    }
    if (!response.ok) throw new SupportMessageStoreError('SUPPORT_MESSAGE_STORE_UNAVAILABLE');
    if (text.length > maxResponseLength) {
      throw new SupportMessageStoreError('SUPPORT_MESSAGE_STORE_RESPONSE_INVALID');
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new SupportMessageStoreError('SUPPORT_MESSAGE_STORE_RESPONSE_INVALID');
    }
  }

  async listMessages(ticketId: string): Promise<SupportMessageListResult> {
    const value = object(
      await this.#rpc(
        'list_support_messages',
        { p_ticket_id: inputUuid(ticketId) },
        MAX_LIST_RESPONSE_LENGTH,
      ),
    );
    if (value.state === 'not_found') return { state: 'not_found' };
    if (value.state !== 'ok' || !Array.isArray(value.messages)) {
      throw new SupportMessageStoreError('SUPPORT_MESSAGE_STORE_RESPONSE_INVALID');
    }
    return { state: 'ok', messages: value.messages.map(responseMessageSummary) };
  }

  async postMessage(
    ticketId: string,
    sender: (typeof SENDERS)[number],
    body: string,
  ): Promise<SupportMessagePostResult> {
    const value = object(
      await this.#rpc('submit_support_message', {
        p_ticket_id: inputUuid(ticketId),
        p_sender: inputSender(sender),
        p_body: inputBody(body),
      }),
    );
    if (value.state === 'not_found') return { state: 'not_found' };
    if (value.state !== 'created') {
      throw new SupportMessageStoreError('SUPPORT_MESSAGE_STORE_RESPONSE_INVALID');
    }
    return { state: 'created', message: responseMessageSummary(value) };
  }
}
