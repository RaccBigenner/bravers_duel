import { ONLINE_CLIENT_HEADER, ONLINE_CLIENT_HEADER_VALUE } from './matchTransport';

/**
 * OLG-112: `POST /auth/link/{provider}/start`（server/src/http/identityLinkController.ts）を叩く
 * クライアント側transport。`queueTransport.ts`/`roomTransport.ts`と同じ形（same-origin限定・
 * bounded read・fail closed）に揃える。成功時は`{ redirectUrl }`をそのまま返すだけで、実際の
 * `window.location`遷移はUI側（IdentityLinkPanel.tsx）の責務にする（testで遷移を検証しやすくする）。
 */
export type ExternalIdentityLinkProvider = 'google' | 'line';

const MAX_IDENTITY_LINK_RESPONSE_BYTES = 4 * 1024;

export type IdentityLinkTransportErrorCode =
  | 'SESSION_REQUIRED'
  | 'PROVIDER_ALREADY_LINKED'
  | 'PROVIDER_LINK_UNAVAILABLE'
  | 'IDENTITY_LINK_UNAVAILABLE'
  | 'NETWORK';

/** controllerが返し得るcodeのうちtransportがそのまま伝える分だけ（残りはfail closedでIDENTITY_LINK_UNAVAILABLEへ潰す）。 */
const KNOWN_IDENTITY_LINK_ERROR_CODES: readonly IdentityLinkTransportErrorCode[] = [
  'SESSION_REQUIRED',
  'PROVIDER_ALREADY_LINKED',
  'PROVIDER_LINK_UNAVAILABLE',
];

export class IdentityLinkTransportError extends Error {
  constructor(
    public readonly code: IdentityLinkTransportErrorCode,
    public readonly status: number | null = null,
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
  const body = await readBoundedJson(response);
  const code = body && typeof body === 'object' && 'error' in body ? (body as { error: unknown }).error : null;
  if (typeof code === 'string' && (KNOWN_IDENTITY_LINK_ERROR_CODES as readonly string[]).includes(code)) {
    return new IdentityLinkTransportError(code as IdentityLinkTransportErrorCode, response.status);
  }
  return new IdentityLinkTransportError('IDENTITY_LINK_UNAVAILABLE', response.status);
}

/** 遷移先はGoogle/LINEの既知authorize endpointのみを許す。壊れた/不審なURLへは絶対に遷移しない。 */
function isSafeRedirectUrl(value: string): boolean {
  if (value.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'https:';
}

export interface IdentityLinkStartResult {
  readonly redirectUrl: string;
}

/** OnlineBattle系画面が受け取る最小面。testはこれを実装したfakeを渡す。 */
export interface IdentityLinkTransport {
  start(provider: ExternalIdentityLinkProvider): Promise<IdentityLinkStartResult>;
}

export class BrowserIdentityLinkTransport implements IdentityLinkTransport {
  constructor(private readonly dependencies: IdentityLinkTransportDependencies) {}

  async start(provider: ExternalIdentityLinkProvider): Promise<IdentityLinkStartResult> {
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
    const parsed = await readBoundedJson(response);
    const redirectUrl =
      parsed && typeof parsed === 'object' ? (parsed as { redirectUrl?: unknown }).redirectUrl : null;
    if (typeof redirectUrl !== 'string' || !isSafeRedirectUrl(redirectUrl)) {
      throw new IdentityLinkTransportError('IDENTITY_LINK_UNAVAILABLE', response.status);
    }
    return { redirectUrl };
  }
}

export function createBrowserIdentityLinkTransport(): BrowserIdentityLinkTransport {
  return new BrowserIdentityLinkTransport({ fetch: window.fetch.bind(window) });
}
