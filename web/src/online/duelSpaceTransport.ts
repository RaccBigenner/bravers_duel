import { parseDuelSpaceResponse, type DuelSpaceResponse } from '@bravers/protocol';
import { ONLINE_CLIENT_HEADER, ONLINE_CLIENT_HEADER_VALUE } from './matchTransport';

/**
 * OLG-400由来のduel space API（NPC/PLAYER共通actor一覧、G4）向けクライアント。
 * `roomTransport.ts`と同じ形（same-origin限定・bounded read・fail closed）に揃える。
 */
const MAX_DUEL_SPACE_RESPONSE_BYTES = 32 * 1024;

export type DuelSpaceErrorCode =
  | 'SESSION_REQUIRED'
  | 'SESSION_INTEGRITY_FAILURE'
  | 'RATE_LIMITED'
  | 'DUEL_SPACE_ACCESS_UNAVAILABLE'
  | 'NETWORK';

const KNOWN_DUEL_SPACE_ERROR_CODES: readonly DuelSpaceErrorCode[] = [
  'SESSION_REQUIRED',
  'SESSION_INTEGRITY_FAILURE',
];

export class DuelSpaceTransportError extends Error {
  constructor(
    public readonly code: DuelSpaceErrorCode,
    public readonly status: number | null = null,
    public readonly retryAfterMs: number | null = null,
  ) {
    super(`DUEL_SPACE_TRANSPORT_${code}`);
    this.name = 'DuelSpaceTransportError';
  }
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface DuelSpaceTransportDependencies {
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
    (!/^\d+$/.test(declared) || Number(declared) > MAX_DUEL_SPACE_RESPONSE_BYTES)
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
      if (total > MAX_DUEL_SPACE_RESPONSE_BYTES) {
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

async function classifyErrorResponse(response: Response): Promise<DuelSpaceTransportError> {
  if (response.status === 429) {
    const seconds = Number(response.headers.get('Retry-After'));
    return new DuelSpaceTransportError(
      'RATE_LIMITED',
      response.status,
      Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1_000, 30_000) : 1_000,
    );
  }
  const body = await readBoundedJson(response);
  const code = body && typeof body === 'object' && 'error' in body ? (body as { error: unknown }).error : null;
  if (typeof code === 'string' && (KNOWN_DUEL_SPACE_ERROR_CODES as readonly string[]).includes(code)) {
    return new DuelSpaceTransportError(code as DuelSpaceErrorCode, response.status);
  }
  return new DuelSpaceTransportError('DUEL_SPACE_ACCESS_UNAVAILABLE', response.status);
}

async function post(dependencies: DuelSpaceTransportDependencies, path: string): Promise<Response> {
  try {
    return await dependencies.fetch(path, {
      method: 'POST',
      headers: requestHeaders(),
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      body: '{}',
    });
  } catch {
    throw new DuelSpaceTransportError('NETWORK');
  }
}

/** DuelSpace画面が受け取る最小面。testはこれを実装したfakeを渡す。 */
export interface DuelSpaceTransport {
  /** 入室・heartbeat兼用。呼ぶたびに最新のactor一覧を返す。 */
  enter(): Promise<DuelSpaceResponse>;
  /** 退室。画面を離れる時に呼ぶ（呼ばなくてもTTL経過で自然に一覧から消える）。 */
  leave(): Promise<void>;
}

export class BrowserDuelSpaceTransport implements DuelSpaceTransport {
  constructor(private readonly dependencies: DuelSpaceTransportDependencies) {}

  async enter(): Promise<DuelSpaceResponse> {
    const response = await post(this.dependencies, '/duelspace/enter');
    if (response.status !== 200) throw await classifyErrorResponse(response);
    const parsed = parseDuelSpaceResponse(await readBoundedJson(response));
    if (!parsed) throw new DuelSpaceTransportError('DUEL_SPACE_ACCESS_UNAVAILABLE', response.status);
    return parsed;
  }

  async leave(): Promise<void> {
    const response = await post(this.dependencies, '/duelspace/leave');
    if (response.status !== 204) throw await classifyErrorResponse(response);
  }
}

export function createBrowserDuelSpaceTransport(): BrowserDuelSpaceTransport {
  return new BrowserDuelSpaceTransport({ fetch: window.fetch.bind(window) });
}
