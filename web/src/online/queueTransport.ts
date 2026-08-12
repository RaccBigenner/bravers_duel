import { parseQueueResponse, parseQueueStatusResponse, type QueueResponse, type QueueStatusResponse } from '@bravers/protocol';
import type { DeckList } from '@bravers/engine';
import { ONLINE_CLIENT_HEADER, ONLINE_CLIENT_HEADER_VALUE } from './matchTransport';

/**
 * OLG-402/OLG-403由来のqueue API（クイック対戦の待ち行列、G4）向けクライアント。
 * `roomTransport.ts`/`duelSpaceTransport.ts`と同じ形（same-origin限定・bounded read・
 * fail closed）に揃える。
 *
 * OLG-402残り: `join`は自分のdeckを送る（`roomTransport.ts`の`markReady`と同じ形）。
 */
const MAX_QUEUE_RESPONSE_BYTES = 4 * 1024;

export type QueueErrorCode =
  | 'SESSION_REQUIRED'
  | 'SESSION_INTEGRITY_FAILURE'
  | 'RATE_LIMITED'
  | 'QUEUE_ACCESS_UNAVAILABLE'
  | 'NETWORK';

const KNOWN_QUEUE_ERROR_CODES: readonly QueueErrorCode[] = [
  'SESSION_REQUIRED',
  'SESSION_INTEGRITY_FAILURE',
];

export class QueueTransportError extends Error {
  constructor(
    public readonly code: QueueErrorCode,
    public readonly status: number | null = null,
    public readonly retryAfterMs: number | null = null,
  ) {
    super(`QUEUE_TRANSPORT_${code}`);
    this.name = 'QueueTransportError';
  }
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface QueueTransportDependencies {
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
    (!/^\d+$/.test(declared) || Number(declared) > MAX_QUEUE_RESPONSE_BYTES)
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
      if (total > MAX_QUEUE_RESPONSE_BYTES) {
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

async function classifyErrorResponse(response: Response): Promise<QueueTransportError> {
  if (response.status === 429) {
    const seconds = Number(response.headers.get('Retry-After'));
    return new QueueTransportError(
      'RATE_LIMITED',
      response.status,
      Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1_000, 30_000) : 1_000,
    );
  }
  const body = await readBoundedJson(response);
  const code = body && typeof body === 'object' && 'error' in body ? (body as { error: unknown }).error : null;
  if (typeof code === 'string' && (KNOWN_QUEUE_ERROR_CODES as readonly string[]).includes(code)) {
    return new QueueTransportError(code as QueueErrorCode, response.status);
  }
  return new QueueTransportError('QUEUE_ACCESS_UNAVAILABLE', response.status);
}

async function post(
  dependencies: QueueTransportDependencies,
  path: string,
  body: string = '{}',
): Promise<Response> {
  try {
    return await dependencies.fetch(path, {
      method: 'POST',
      headers: requestHeaders(),
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      body,
    });
  } catch {
    throw new QueueTransportError('NETWORK');
  }
}

/** QuickMatch画面が受け取る最小面。testはこれを実装したfakeを渡す。 */
export interface QueueTransport {
  /**
   * 参加・heartbeat兼用。自分のdeckを渡す（`roomTransport.ts`のmarkReadyと同じ形）。
   * 呼ぶたびに他の待機者との組み合わせを試みる。
   */
  join(deck: DeckList): Promise<QueueResponse>;
  /** 待機列から抜ける（既に組まれた後は対象外）。 */
  cancel(): Promise<void>;
  /** OLG-403: 参加前の「待機者なし/相手が待機中」。名前・レート・人数は含まない。 */
  status(): Promise<QueueStatusResponse>;
}

export class BrowserQueueTransport implements QueueTransport {
  constructor(private readonly dependencies: QueueTransportDependencies) {}

  async join(deck: DeckList): Promise<QueueResponse> {
    const response = await post(this.dependencies, '/queue/join', JSON.stringify({ deck }));
    if (response.status !== 200) throw await classifyErrorResponse(response);
    const parsed = parseQueueResponse(await readBoundedJson(response));
    if (!parsed) throw new QueueTransportError('QUEUE_ACCESS_UNAVAILABLE', response.status);
    return parsed;
  }

  async cancel(): Promise<void> {
    const response = await post(this.dependencies, '/queue/cancel');
    if (response.status !== 204) throw await classifyErrorResponse(response);
  }

  async status(): Promise<QueueStatusResponse> {
    const response = await post(this.dependencies, '/queue/status');
    if (response.status !== 200) throw await classifyErrorResponse(response);
    const parsed = parseQueueStatusResponse(await readBoundedJson(response));
    if (!parsed) throw new QueueTransportError('QUEUE_ACCESS_UNAVAILABLE', response.status);
    return parsed;
  }
}

export function createBrowserQueueTransport(): BrowserQueueTransport {
  return new BrowserQueueTransport({ fetch: window.fetch.bind(window) });
}
