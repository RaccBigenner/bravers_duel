import { ONLINE_CLIENT_HEADER, ONLINE_CLIENT_HEADER_VALUE } from './matchTransport';

/**
 * OLG-112: `POST /auth/link/{provider}/start`（server/src/http/identityLinkController.ts）を
 * 叩くtransport層。`queueTransport.ts`/`supportTicketTransport.ts`と同じ形
 * （same-origin限定・bounded read・fail closed）に揃える。
 * callback側（成功/失敗クエリの解釈）は別途 `identityLinkCallback.ts`（未着手）で扱う。
 */
const MAX_IDENTITY_LINK_RESPONSE_BYTES = 4 * 1024;

export type IdentityLinkProvider = 'google' | 'line';

export interface IdentityLinkStartResult {
  redirectUrl: string;
}

export type IdentityLinkErrorCode =
  | 'SESSION_REQUIRED'
  | 'SESSION_INTEGRITY_FAILURE'
  | 'PROVIDER_ALREADY_LINKED'
  | 'PROVIDER_LINK_UNAVAILABLE'
  | 'IDENTITY_LINK_UNAVAILABLE'
  | 'RATE_LIMITED'
  | 'NETWORK';

const KNOWN_IDENTITY_LINK_ERROR_CODES: readonly IdentityLinkErrorCode[] = [
  'SESSION_REQUIRED',
  'SESSION_INTEGRITY_FAILURE',
  'PROVIDER_ALREADY_LINKED',
  'PROVIDER_LINK_UNAVAILABLE',
];

export class IdentityLinkTransportError extends Error {
  constructor(
    public readonly code: IdentityLinkErrorCode,
    public readonly status: number | null = null,
    public readonly retryAfterMs: number | null = null,
  ) {
    super(`IDENTITY_LINK_TRANSPORT_${code}`);
    this.name = 'IdentityLinkTransportError';
  }
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface IdentityLinkTransportDependencies {
  fetch: FetchLike;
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
    (!/^\d+$/.test(declared) || Number(declared) > MAX_IDENTITY_LINK_RESPONSE_BYTES)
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
      if (total > MAX_IDENTITY_LINK_RESPONSE_BYTES) {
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

async function classifyErrorResponse(response: Response): Promise<IdentityLinkTransportError> {
  if (response.status === 429) {
    const seconds = Number(response.headers.get('Retry-After'));
    return new IdentityLinkTransportError(
      'RATE_LIMITED',
      response.status,
      Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1_000, 30_000) : 1_000,
    );
  }
  const body = await readBoundedJson(response);
  const code = body && typeof body === 'object' && 'error' in body ? (body as { error: unknown }).error : null;
  if (typeof code === 'string' && (KNOWN_IDENTITY_LINK_ERROR_CODES as readonly string[]).includes(code)) {
    return new IdentityLinkTransportError(code as IdentityLinkErrorCode, response.status);
  }
  return new IdentityLinkTransportError('IDENTITY_LINK_UNAVAILABLE', response.status);
}

/** redirectUrlはbrowserをそのまま飛ばす先なので、httpsのみ受け入れる（それ以外はfail closed）。 */
function parseIdentityLinkStartResponse(value: unknown): IdentityLinkStartResult | null {
  if (!value || typeof value !== 'object') return null;
  const redirectUrl = (value as { redirectUrl?: unknown }).redirectUrl;
  if (typeof redirectUrl !== 'string' || redirectUrl.length === 0 || redirectUrl.length > 2048) return null;
  try {
    if (new URL(redirectUrl).protocol !== 'https:') return null;
  } catch {
    return null;
  }
  return { redirectUrl };
}

/** 連携ボタンが受け取る最小面。testはこれを実装したfakeを渡す。 */
export interface IdentityLinkTransport {
  /** authorize URLを予約・取得する。呼び出し側はこのURLへ画面遷移させる。 */
  start(provider: IdentityLinkProvider): Promise<IdentityLinkStartResult>;
}

export class BrowserIdentityLinkTransport implements IdentityLinkTransport {
  constructor(private readonly dependencies: IdentityLinkTransportDependencies) {}

  async start(provider: IdentityLinkProvider): Promise<IdentityLinkStartResult> {
    let response: Response;
    try {
      response = await this.dependencies.fetch(`/auth/link/${provider}/start`, {
        method: 'POST',
        headers: requestHeaders(),
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        body: '{}',
      });
    } catch {
      throw new IdentityLinkTransportError('NETWORK');
    }
    if (response.status !== 200) throw await classifyErrorResponse(response);
    const parsed = parseIdentityLinkStartResponse(await readBoundedJson(response));
    if (!parsed) throw new IdentityLinkTransportError('IDENTITY_LINK_UNAVAILABLE', response.status);
    return parsed;
  }
}

export function createBrowserIdentityLinkTransport(): BrowserIdentityLinkTransport {
  return new BrowserIdentityLinkTransport({ fetch: window.fetch.bind(window) });
}
