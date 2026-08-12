import {
  parseRoomResponse,
  parseRoomSpectateResponse,
  parseRoomSpectatorInviteResponse,
  parseRoomSpectatorProjectionResponse,
  type RoomResponse,
  type RoomSpectateResponse,
  type RoomSpectatorInviteResponse,
  type RoomSpectatorProjectionResponse,
} from '@bravers/protocol';
import type { DeckList } from '@bravers/engine';
import { ONLINE_CLIENT_HEADER, ONLINE_CLIENT_HEADER_VALUE } from './matchTransport';

/**
 * OLG-300由来のroom API（招待ルーム、G3 PvP）向けクライアント。`matchTransport.ts`と
 * 同じ形（same-origin限定・bounded read・fail closed）に揃えるが、matchのretry判定
 * （401/429/5xxの再試行区分）とは要件が別なので、roomはサーバーの`{error: string}`を
 * そのままコードとして持ち回る単純な形にする。
 */
const MAX_ROOM_RESPONSE_BYTES = 8 * 1024;

export type RoomErrorCode =
  | 'ROOM_NOT_FOUND'
  | 'ROOM_FULL'
  | 'ROOM_SELF_JOIN'
  | 'ROOM_NOT_MEMBER'
  | 'ROOM_NOT_HOST'
  | 'ROOM_CODE_EXHAUSTED'
  | 'ROOM_SPECTATE_TOKEN_INVALID'
  | 'ROOM_SPECTATE_IS_PARTICIPANT'
  | 'ROOM_SPECTATE_FULL'
  /** OLG-305 残り: /spectateで参加登録する前に/spectate/projectionを叩いた場合。 */
  | 'ROOM_SPECTATE_NOT_MEMBER'
  | 'SESSION_REQUIRED'
  | 'SESSION_INTEGRITY_FAILURE'
  | 'RATE_LIMITED'
  | 'ROOM_ACCESS_UNAVAILABLE'
  /** OLG-301: room更新自体は成功したがMatchDO.startPvpBattleが失敗した。ready再送で回復する。 */
  | 'ROOM_MATCH_START_UNAVAILABLE'
  | 'NETWORK';

const KNOWN_ROOM_ERROR_CODES: readonly RoomErrorCode[] = [
  'ROOM_NOT_FOUND',
  'ROOM_FULL',
  'ROOM_SELF_JOIN',
  'ROOM_NOT_MEMBER',
  'ROOM_NOT_HOST',
  'ROOM_CODE_EXHAUSTED',
  'ROOM_SPECTATE_TOKEN_INVALID',
  'ROOM_SPECTATE_IS_PARTICIPANT',
  'ROOM_SPECTATE_FULL',
  'ROOM_SPECTATE_NOT_MEMBER',
  'SESSION_REQUIRED',
  'SESSION_INTEGRITY_FAILURE',
  'ROOM_MATCH_START_UNAVAILABLE',
];

export class RoomTransportError extends Error {
  constructor(
    public readonly code: RoomErrorCode,
    public readonly status: number | null = null,
    public readonly retryAfterMs: number | null = null,
  ) {
    super(`ROOM_TRANSPORT_${code}`);
    this.name = 'RoomTransportError';
  }
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface RoomTransportDependencies {
  fetch: FetchLike;
}

function requestHeaders(): Headers {
  const headers = new Headers({ [ONLINE_CLIENT_HEADER]: ONLINE_CLIENT_HEADER_VALUE });
  headers.set('Content-Type', 'application/json');
  return headers;
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const declared = response.headers.get('Content-Length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_ROOM_RESPONSE_BYTES)) {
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
      if (total > MAX_ROOM_RESPONSE_BYTES) {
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

async function classifyErrorResponse(response: Response): Promise<RoomTransportError> {
  if (response.status === 429) {
    const seconds = Number(response.headers.get('Retry-After'));
    return new RoomTransportError(
      'RATE_LIMITED',
      response.status,
      Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1_000, 30_000) : 1_000,
    );
  }
  const body = await readBoundedJson(response);
  const code = body && typeof body === 'object' && 'error' in body ? (body as { error: unknown }).error : null;
  if (typeof code === 'string' && (KNOWN_ROOM_ERROR_CODES as readonly string[]).includes(code)) {
    return new RoomTransportError(code as RoomErrorCode, response.status);
  }
  return new RoomTransportError('ROOM_ACCESS_UNAVAILABLE', response.status);
}

async function parseRoomBody(response: Response): Promise<RoomResponse> {
  const parsed = parseRoomResponse(await readBoundedJson(response));
  if (!parsed) throw new RoomTransportError('ROOM_ACCESS_UNAVAILABLE', response.status);
  return parsed;
}

/** OLG-305 残り: 観戦者向けレスポンスも同じ8KB上限・fail closedパースを使う。 */
async function parseSpectatorBody<T>(
  response: Response,
  parser: (value: unknown) => T | null,
): Promise<T> {
  const parsed = parser(await readBoundedJson(response));
  if (!parsed) throw new RoomTransportError('ROOM_ACCESS_UNAVAILABLE', response.status);
  return parsed;
}

async function post(
  dependencies: RoomTransportDependencies,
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
    throw new RoomTransportError('NETWORK');
  }
}

async function get(dependencies: RoomTransportDependencies, path: string): Promise<Response> {
  try {
    return await dependencies.fetch(path, {
      method: 'GET',
      headers: requestHeaders(),
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
    });
  } catch {
    throw new RoomTransportError('NETWORK');
  }
}

/** RoomLobbyが受け取る最小面。testはこれを実装したfakeを渡す。 */
export interface RoomTransport {
  createRoom(): Promise<RoomResponse>;
  joinRoom(code: string): Promise<RoomResponse>;
  /** OLG-301: 自seatのdeckを渡す。room.state==='starting'になった回はサーバー側がMatchDOを起動する。 */
  markReady(code: string, deck: DeckList): Promise<RoomResponse>;
  roomState(code: string): Promise<RoomResponse>;
  /** OLG-305: hostだけが観戦用招待token（room codeとは別値）を発行できる。 */
  issueSpectatorInvite(code: string): Promise<RoomSpectatorInviteResponse>;
  /** OLG-305: 招待tokenを持つ人だけがread-onlyで観戦参加できる（在籍を登録する）。 */
  spectate(code: string, spectatorToken: string): Promise<RoomSpectateResponse>;
  /** OLG-305 残り: 参加済み観戦者がpollingで対戦盤面を取る。対戦未開始ならprojection: null。 */
  spectateProjection(code: string, spectatorToken: string): Promise<RoomSpectatorProjectionResponse>;
}

export class BrowserRoomTransport implements RoomTransport {
  constructor(private readonly dependencies: RoomTransportDependencies) {}

  async createRoom(): Promise<RoomResponse> {
    const response = await post(this.dependencies, '/rooms');
    if (response.status !== 200 && response.status !== 201) throw await classifyErrorResponse(response);
    return parseRoomBody(response);
  }

  async joinRoom(code: string): Promise<RoomResponse> {
    const response = await post(this.dependencies, `/rooms/${encodeURIComponent(code)}/join`);
    if (response.status !== 200 && response.status !== 201) throw await classifyErrorResponse(response);
    return parseRoomBody(response);
  }

  async markReady(code: string, deck: DeckList): Promise<RoomResponse> {
    const response = await post(
      this.dependencies,
      `/rooms/${encodeURIComponent(code)}/ready`,
      JSON.stringify({ deck }),
    );
    if (response.status !== 200) throw await classifyErrorResponse(response);
    return parseRoomBody(response);
  }

  async roomState(code: string): Promise<RoomResponse> {
    const response = await get(this.dependencies, `/rooms/${encodeURIComponent(code)}`);
    if (response.status !== 200) throw await classifyErrorResponse(response);
    return parseRoomBody(response);
  }

  async issueSpectatorInvite(code: string): Promise<RoomSpectatorInviteResponse> {
    const response = await post(
      this.dependencies,
      `/rooms/${encodeURIComponent(code)}/spectator-invite`,
    );
    if (response.status !== 200) throw await classifyErrorResponse(response);
    return parseSpectatorBody(response, parseRoomSpectatorInviteResponse);
  }

  async spectate(code: string, spectatorToken: string): Promise<RoomSpectateResponse> {
    const response = await post(
      this.dependencies,
      `/rooms/${encodeURIComponent(code)}/spectate`,
      JSON.stringify({ spectatorToken }),
    );
    if (response.status !== 200) throw await classifyErrorResponse(response);
    return parseSpectatorBody(response, parseRoomSpectateResponse);
  }

  async spectateProjection(code: string, spectatorToken: string): Promise<RoomSpectatorProjectionResponse> {
    const response = await post(
      this.dependencies,
      `/rooms/${encodeURIComponent(code)}/spectate/projection`,
      JSON.stringify({ spectatorToken }),
    );
    if (response.status !== 200) throw await classifyErrorResponse(response);
    return parseSpectatorBody(response, parseRoomSpectatorProjectionResponse);
  }
}

export function createBrowserRoomTransport(): BrowserRoomTransport {
  return new BrowserRoomTransport({ fetch: window.fetch.bind(window) });
}
