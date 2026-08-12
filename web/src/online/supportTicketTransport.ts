import {
  parseSupportMessageListResponse,
  parseSupportTicketResponse,
  type SupportMessage,
  type SupportTicketCategory,
  type SupportTicketKind,
  type SupportTicketResponse,
} from '@bravers/protocol';
import { ONLINE_CLIENT_HEADER, ONLINE_CLIENT_HEADER_VALUE } from './matchTransport';

/**
 * OLG-406: 問い合わせ・意見の送信（G4）。`queueTransport.ts`/`duelSpaceTransport.ts`と
 * 同じ形（same-origin限定・bounded read・fail closed）に揃える。
 *
 * OLG-406 残り: player側の返信スレッド閲覧・追記(`getThread`/`reply`、
 * `server/src/http/supportAccessController.ts`の`/support/ticket/thread`・`/support/ticket/reply`)。
 * `submit`と同じくセッションcookie(`credentials: 'same-origin'`)でログイン確認する。
 */
const MAX_SUPPORT_RESPONSE_BYTES = 4 * 1024;
const MAX_SUPPORT_THREAD_RESPONSE_BYTES = 64 * 1024;

export type SupportTicketErrorCode =
  | 'SESSION_REQUIRED'
  | 'SESSION_INTEGRITY_FAILURE'
  | 'CATEGORY_INVALID'
  | 'KIND_INVALID'
  | 'BODY_EMPTY'
  | 'BODY_TOO_LONG'
  | 'DIAGNOSTICS_INVALID'
  | 'SUPPORT_TICKET_NOT_FOUND'
  | 'AUTH_BODY_INVALID'
  | 'RATE_LIMITED'
  | 'SUPPORT_ACCESS_UNAVAILABLE'
  | 'NETWORK';

const KNOWN_SUPPORT_ERROR_CODES: readonly SupportTicketErrorCode[] = [
  'SESSION_REQUIRED',
  'SESSION_INTEGRITY_FAILURE',
  'CATEGORY_INVALID',
  'KIND_INVALID',
  'BODY_EMPTY',
  'BODY_TOO_LONG',
  'DIAGNOSTICS_INVALID',
  'SUPPORT_TICKET_NOT_FOUND',
  'AUTH_BODY_INVALID',
];

export class SupportTicketTransportError extends Error {
  constructor(
    public readonly code: SupportTicketErrorCode,
    public readonly status: number | null = null,
    public readonly retryAfterMs: number | null = null,
  ) {
    super(`SUPPORT_TICKET_TRANSPORT_${code}`);
    this.name = 'SupportTicketTransportError';
  }
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface SupportTicketTransportDependencies {
  fetch: FetchLike;
}

export interface SupportTicketSubmission {
  category: SupportTicketCategory;
  kind: SupportTicketKind;
  body: string;
  diagnostics: Record<string, string | number>;
}

function requestHeaders(): Headers {
  const headers = new Headers({ [ONLINE_CLIENT_HEADER]: ONLINE_CLIENT_HEADER_VALUE });
  headers.set('Content-Type', 'application/json');
  return headers;
}

async function readBoundedJson(
  response: Response,
  maxBytes: number = MAX_SUPPORT_RESPONSE_BYTES,
): Promise<unknown> {
  const declared = response.headers.get('Content-Length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
    return null;
  }
  if (!response.body) return null;

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return null;
  }
}

async function classifyErrorResponse(response: Response): Promise<SupportTicketTransportError> {
  if (response.status === 429) {
    const seconds = Number(response.headers.get('Retry-After'));
    return new SupportTicketTransportError(
      'RATE_LIMITED',
      response.status,
      Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1_000, 30_000) : 1_000,
    );
  }
  const body = await readBoundedJson(response);
  const code = body && typeof body === 'object' && 'error' in body ? (body as { error: unknown }).error : null;
  if (typeof code === 'string' && (KNOWN_SUPPORT_ERROR_CODES as readonly string[]).includes(code)) {
    return new SupportTicketTransportError(code as SupportTicketErrorCode, response.status);
  }
  return new SupportTicketTransportError('SUPPORT_ACCESS_UNAVAILABLE', response.status);
}

/** QuickMatch画面等が受け取る最小面。testはこれを実装したfakeを渡す。 */
export interface SupportTicketTransport {
  submit(input: SupportTicketSubmission): Promise<SupportTicketResponse>;
  getThread(receiptId: string): Promise<readonly SupportMessage[]>;
  reply(receiptId: string, body: string): Promise<SupportMessage>;
}

export class BrowserSupportTicketTransport implements SupportTicketTransport {
  constructor(private readonly dependencies: SupportTicketTransportDependencies) {}

  async submit(input: SupportTicketSubmission): Promise<SupportTicketResponse> {
    let response: Response;
    try {
      response = await this.dependencies.fetch('/support/ticket', {
        method: 'POST',
        headers: requestHeaders(),
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        body: JSON.stringify(input),
      });
    } catch {
      throw new SupportTicketTransportError('NETWORK');
    }
    if (response.status !== 200) throw await classifyErrorResponse(response);
    const parsed = parseSupportTicketResponse(await readBoundedJson(response));
    if (!parsed) throw new SupportTicketTransportError('SUPPORT_ACCESS_UNAVAILABLE', response.status);
    return parsed;
  }

  async getThread(receiptId: string): Promise<readonly SupportMessage[]> {
    let response: Response;
    try {
      response = await this.dependencies.fetch('/support/ticket/thread', {
        method: 'POST',
        headers: requestHeaders(),
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        body: JSON.stringify({ receiptId }),
      });
    } catch {
      throw new SupportTicketTransportError('NETWORK');
    }
    if (response.status !== 200) throw await classifyErrorResponse(response);
    const parsed = parseSupportMessageListResponse(
      await readBoundedJson(response, MAX_SUPPORT_THREAD_RESPONSE_BYTES),
    );
    if (!parsed) throw new SupportTicketTransportError('SUPPORT_ACCESS_UNAVAILABLE', response.status);
    return parsed.messages;
  }

  async reply(receiptId: string, body: string): Promise<SupportMessage> {
    let response: Response;
    try {
      response = await this.dependencies.fetch('/support/ticket/reply', {
        method: 'POST',
        headers: requestHeaders(),
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        body: JSON.stringify({ receiptId, body }),
      });
    } catch {
      throw new SupportTicketTransportError('NETWORK');
    }
    if (response.status !== 200) throw await classifyErrorResponse(response);
    // controllerは単一messageをそのまま返す({type,messages:[]}で包まない)。既存のlist response
    // parserへ1件だけ包んで検査ロジックの重複を避ける(supportAdminTransport.tsのreplyと同じ形)。
    const parsed = parseSupportMessageListResponse({
      type: 'supportMessageList',
      messages: [await readBoundedJson(response)],
    });
    if (!parsed || parsed.messages.length !== 1) {
      throw new SupportTicketTransportError('SUPPORT_ACCESS_UNAVAILABLE', response.status);
    }
    return parsed.messages[0];
  }
}

export function createBrowserSupportTicketTransport(): BrowserSupportTicketTransport {
  return new BrowserSupportTicketTransport({ fetch: window.fetch.bind(window) });
}
