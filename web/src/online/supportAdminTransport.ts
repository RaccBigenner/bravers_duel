import {
  parseSupportMessageListResponse,
  parseSupportTicketAdminListResponse,
  type SupportMessage,
  type SupportTicketAdminSummary,
  type SupportTicketStatus,
} from '@bravers/protocol';
import { ONLINE_CLIENT_HEADER, ONLINE_CLIENT_HEADER_VALUE } from './matchTransport';

/**
 * OLG-406 残り: 問い合わせ・意見の管理画面キュー(一覧・状態遷移)のWeb UI配線。
 * `server/src/http/supportAdminAccessController.ts`と同じ形(same-origin限定・固定bearer token・
 * POST JSON body)に揃える。プレイヤー側の`supportTicketTransport.ts`とは異なり、
 * セッションcookieではなく運用者が入力したtokenを`Authorization: Bearer`で毎回渡す
 * (Cookieに保存しない=長期保持しない、という選択。保持は呼び出し元のsessionStorage任せ)。
 */
const MAX_SUPPORT_ADMIN_RESPONSE_BYTES = 64 * 1024;

export type SupportAdminErrorCode =
  | 'SUPPORT_TICKET_ADMIN_UNAVAILABLE'
  | 'SUPPORT_TICKET_ADMIN_TOKEN_INVALID'
  | 'SUPPORT_TICKET_NOT_FOUND'
  | 'AUTH_BODY_INVALID'
  | 'SUPPORT_ADMIN_UNAVAILABLE'
  | 'NETWORK';

const KNOWN_SUPPORT_ADMIN_ERROR_CODES: readonly SupportAdminErrorCode[] = [
  'SUPPORT_TICKET_ADMIN_UNAVAILABLE',
  'SUPPORT_TICKET_ADMIN_TOKEN_INVALID',
  'SUPPORT_TICKET_NOT_FOUND',
  'AUTH_BODY_INVALID',
];

export class SupportAdminTransportError extends Error {
  constructor(
    public readonly code: SupportAdminErrorCode,
    public readonly status: number | null = null,
  ) {
    super(`SUPPORT_ADMIN_TRANSPORT_${code}`);
    this.name = 'SupportAdminTransportError';
  }
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface SupportAdminTransportDependencies {
  fetch: FetchLike;
}

export interface SupportAdminListQuery {
  status: SupportTicketStatus | null;
  before: string | null;
  limit: number | null;
}

export interface SupportAdminStatusUpdate {
  ticketId: string;
  status: SupportTicketStatus;
  note: string | null;
}

export interface SupportAdminReplyInput {
  ticketId: string;
  body: string;
}

/** 呼び出し元(SupportAdminQueue.tsx)が受け取る最小面。testはこれを実装したfakeを渡す。 */
export interface SupportAdminTransport {
  listTickets(token: string, query: SupportAdminListQuery): Promise<readonly SupportTicketAdminSummary[]>;
  updateStatus(token: string, input: SupportAdminStatusUpdate): Promise<{ ticketId: string; status: SupportTicketStatus }>;
  listMessages(token: string, ticketId: string): Promise<readonly SupportMessage[]>;
  reply(token: string, input: SupportAdminReplyInput): Promise<SupportMessage>;
}

function requestHeaders(token: string): Headers {
  const headers = new Headers({ [ONLINE_CLIENT_HEADER]: ONLINE_CLIENT_HEADER_VALUE });
  headers.set('Content-Type', 'application/json');
  headers.set('Authorization', `Bearer ${token}`);
  return headers;
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const declared = response.headers.get('Content-Length');
  if (
    declared !== null &&
    (!/^\d+$/.test(declared) || Number(declared) > MAX_SUPPORT_ADMIN_RESPONSE_BYTES)
  ) {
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
      if (total > MAX_SUPPORT_ADMIN_RESPONSE_BYTES) {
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

async function classifyErrorResponse(response: Response): Promise<SupportAdminTransportError> {
  const body = await readBoundedJson(response);
  const code = body && typeof body === 'object' && 'error' in body ? (body as { error: unknown }).error : null;
  if (typeof code === 'string' && (KNOWN_SUPPORT_ADMIN_ERROR_CODES as readonly string[]).includes(code)) {
    return new SupportAdminTransportError(code as SupportAdminErrorCode, response.status);
  }
  return new SupportAdminTransportError('SUPPORT_ADMIN_UNAVAILABLE', response.status);
}

export class BrowserSupportAdminTransport implements SupportAdminTransport {
  constructor(private readonly dependencies: SupportAdminTransportDependencies) {}

  async listTickets(
    token: string,
    query: SupportAdminListQuery,
  ): Promise<readonly SupportTicketAdminSummary[]> {
    let response: Response;
    try {
      response = await this.dependencies.fetch('/support/admin/tickets/list', {
        method: 'POST',
        headers: requestHeaders(token),
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        body: JSON.stringify({
          status: query.status,
          before: query.before,
          limit: query.limit,
        }),
      });
    } catch {
      throw new SupportAdminTransportError('NETWORK');
    }
    if (response.status !== 200) throw await classifyErrorResponse(response);
    const parsed = parseSupportTicketAdminListResponse(await readBoundedJson(response));
    if (!parsed) throw new SupportAdminTransportError('SUPPORT_ADMIN_UNAVAILABLE', response.status);
    return parsed.tickets;
  }

  async updateStatus(
    token: string,
    input: SupportAdminStatusUpdate,
  ): Promise<{ ticketId: string; status: SupportTicketStatus }> {
    let response: Response;
    try {
      response = await this.dependencies.fetch('/support/admin/tickets/status', {
        method: 'POST',
        headers: requestHeaders(token),
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        body: JSON.stringify(input),
      });
    } catch {
      throw new SupportAdminTransportError('NETWORK');
    }
    if (response.status !== 200) throw await classifyErrorResponse(response);
    const body = await readBoundedJson(response);
    if (
      !body ||
      typeof body !== 'object' ||
      typeof (body as { ticketId?: unknown }).ticketId !== 'string' ||
      typeof (body as { status?: unknown }).status !== 'string'
    ) {
      throw new SupportAdminTransportError('SUPPORT_ADMIN_UNAVAILABLE', response.status);
    }
    return {
      ticketId: (body as { ticketId: string }).ticketId,
      status: (body as { status: SupportTicketStatus }).status,
    };
  }

  async listMessages(token: string, ticketId: string): Promise<readonly SupportMessage[]> {
    let response: Response;
    try {
      response = await this.dependencies.fetch('/support/admin/tickets/messages', {
        method: 'POST',
        headers: requestHeaders(token),
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        body: JSON.stringify({ ticketId }),
      });
    } catch {
      throw new SupportAdminTransportError('NETWORK');
    }
    if (response.status !== 200) throw await classifyErrorResponse(response);
    const parsed = parseSupportMessageListResponse(await readBoundedJson(response));
    if (!parsed) throw new SupportAdminTransportError('SUPPORT_ADMIN_UNAVAILABLE', response.status);
    return parsed.messages;
  }

  async reply(token: string, input: SupportAdminReplyInput): Promise<SupportMessage> {
    let response: Response;
    try {
      response = await this.dependencies.fetch('/support/admin/tickets/reply', {
        method: 'POST',
        headers: requestHeaders(token),
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        body: JSON.stringify(input),
      });
    } catch {
      throw new SupportAdminTransportError('NETWORK');
    }
    if (response.status !== 200) throw await classifyErrorResponse(response);
    // controllerはlist系と違い単一messageをそのまま返す({type,messages:[]}で包まない)。
    // 検査ロジックを重複させないよう、既存のlist response parserへ1件だけ包んで通す。
    const parsed = parseSupportMessageListResponse({
      type: 'supportMessageList',
      messages: [await readBoundedJson(response)],
    });
    if (!parsed || parsed.messages.length !== 1) {
      throw new SupportAdminTransportError('SUPPORT_ADMIN_UNAVAILABLE', response.status);
    }
    return parsed.messages[0];
  }
}

export function createBrowserSupportAdminTransport(): BrowserSupportAdminTransport {
  return new BrowserSupportAdminTransport({ fetch: window.fetch.bind(window) });
}
