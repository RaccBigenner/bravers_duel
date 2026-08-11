import { parseServiceStatusResponse, type ServiceStatusResponse } from '@bravers/protocol';
import { ONLINE_CLIENT_HEADER, ONLINE_CLIENT_HEADER_VALUE } from './matchTransport';

/**
 * OLG-407由来のservice status API（障害/混雑/メンテナンス/機能停止の状態表示、G4）向けクライアント。
 * `duelSpaceTransport.ts`と同じ形（same-origin限定・bounded read・fail closed）に揃えるが、
 * `GET /status`はセッションcookieを前提としない公開読み取りのため`credentials`を送らない。
 */
const MAX_STATUS_RESPONSE_BYTES = 4 * 1024;

export class StatusTransportError extends Error {
  constructor(public readonly status: number | null = null) {
    super('STATUS_TRANSPORT_UNAVAILABLE');
    this.name = 'StatusTransportError';
  }
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface StatusTransportDependencies {
  fetch: FetchLike;
}

function requestHeaders(): Headers {
  return new Headers({ [ONLINE_CLIENT_HEADER]: ONLINE_CLIENT_HEADER_VALUE });
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const declared = response.headers.get('Content-Length');
  if (
    declared !== null &&
    (!/^\d+$/.test(declared) || Number(declared) > MAX_STATUS_RESPONSE_BYTES)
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
      if (total > MAX_STATUS_RESPONSE_BYTES) {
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

/** 画面が受け取る最小面。testはこれを実装したfakeを渡す。 */
export interface StatusTransport {
  /** 現在のサービス状態を読む。障害/未設定/パース失敗は例外にせず`normal`同等の値へ倒す呼び出し側の責務。 */
  get(): Promise<ServiceStatusResponse>;
}

export class BrowserStatusTransport implements StatusTransport {
  constructor(private readonly dependencies: StatusTransportDependencies) {}

  async get(): Promise<ServiceStatusResponse> {
    let response: Response;
    try {
      response = await this.dependencies.fetch('/status', {
        method: 'GET',
        headers: requestHeaders(),
        cache: 'no-store',
        redirect: 'error',
      });
    } catch {
      throw new StatusTransportError(null);
    }
    if (response.status !== 200) throw new StatusTransportError(response.status);
    const parsed = parseServiceStatusResponse(await readBoundedJson(response));
    if (!parsed) throw new StatusTransportError(response.status);
    return parsed;
  }
}

export function createBrowserStatusTransport(): BrowserStatusTransport {
  return new BrowserStatusTransport({ fetch: window.fetch.bind(window) });
}
