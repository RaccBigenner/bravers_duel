import {
  parseSupportTicketResponse,
  type SupportTicketCategory,
  type SupportTicketKind,
  type SupportTicketResponse,
} from '@bravers/protocol';
import { ONLINE_CLIENT_HEADER, ONLINE_CLIENT_HEADER_VALUE } from './matchTransport';

/**
 * OLG-406: 問い合わせ・意見の送信（G4）。`queueTransport.ts`/`duelSpaceTransport.ts`と
 * 同じ形（same-origin限定・bounded read・fail closed）に揃える。
 */
const MAX_SUPPORT_RESPONSE_BYTES = 4 * 1024;

export type SupportTicketErrorCode =
  | 'SESSION_REQUIRED'
  | 'SESSION_INTEGRITY_FAILURE'
  | 'CATEGORY_INVALID'
  | 'KIND_INVALID'
  | 'BODY_EMPTY'
  | 'BODY_TOO_LONG'
  | 'DIAGNOSTICS_INVALID'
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

async function readBoundedJson(response: Response): Promise<unknown> {
  const declared = response.headers.get('Content-Length');
  if (
    declared !== null &&
    (!/^\d+$/.test(declared) || Number(declared) > MAX_SUPPORT_RESPONSE_BYTES)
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
      if (total > MAX_SUPPORT_RESPONSE_BYTES) {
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
}

export function createBrowserSupportTicketTransport(): BrowserSupportTicketTransport {
  return new BrowserSupportTicketTransport({ fetch: window.fetch.bind(window) });
}
