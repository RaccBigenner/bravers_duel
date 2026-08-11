import { describe, expect, it } from 'vitest';
import type { DeckList } from '@bravers/engine';
import {
  BrowserRoomTransport,
  RoomTransportError,
} from '../src/online/roomTransport';
import { ONLINE_CLIENT_HEADER, ONLINE_CLIENT_HEADER_VALUE } from '../src/online/matchTransport';

const TEST_DECK: DeckList = { characterIds: ['c1', 'c2', 'c3'], cardIds: Array(40).fill('s1') };

function roomBody(overrides: Partial<{ code: string; state: string; hostReady: boolean; guestReady: boolean; matchId: string | null; viewerSeat: string }> = {}) {
  return {
    type: 'room',
    viewerSeat: overrides.viewerSeat ?? 'host',
    room: {
      code: overrides.code ?? 'ABCDEF',
      state: overrides.state ?? 'waiting_for_guest',
      hostReady: overrides.hostReady ?? false,
      guestReady: overrides.guestReady ?? false,
      matchId: overrides.matchId ?? null,
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('OLG-300 Step G: roomTransport', () => {
  it('createRoomはsame-origin POST /roomsを送りRoomResponseへ解釈する', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const transport = new BrowserRoomTransport({
      fetch: async (input, init = {}) => {
        calls.push({ input: String(input), init });
        return jsonResponse(roomBody(), 201);
      },
    });
    const result = await transport.createRoom();
    expect(result.room.code).toBe('ABCDEF');
    expect(result.viewerSeat).toBe('host');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toBe('/rooms');
    expect(calls[0]?.init).toMatchObject({ method: 'POST', body: '{}', credentials: 'same-origin' });
    expect(new Headers(calls[0]?.init.headers).get(ONLINE_CLIENT_HEADER)).toBe(ONLINE_CLIENT_HEADER_VALUE);
  });

  it('joinRoom/markReady/roomStateはそれぞれ正しいパスとmethodを使う', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const transport = new BrowserRoomTransport({
      fetch: async (input, init = {}) => {
        calls.push({ input: String(input), init });
        return jsonResponse(roomBody({ viewerSeat: 'guest' }));
      },
    });
    await transport.joinRoom('abcdef');
    await transport.markReady('abcdef', TEST_DECK);
    await transport.roomState('abcdef');
    expect(calls.map((c) => [c.input, c.init.method])).toEqual([
      ['/rooms/abcdef/join', 'POST'],
      ['/rooms/abcdef/ready', 'POST'],
      ['/rooms/abcdef', 'GET'],
    ]);
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ deck: TEST_DECK });
  });

  it('サーバーの{error}コードをRoomTransportErrorへ写す', async () => {
    const transport = new BrowserRoomTransport({
      fetch: async () => jsonResponse({ error: 'ROOM_FULL' }, 409),
    });
    await expect(transport.joinRoom('ABCDEF')).rejects.toMatchObject({
      code: 'ROOM_FULL',
      status: 409,
    });
  });

  it('429はRetry-Afterをms換算しRATE_LIMITEDにする', async () => {
    const transport = new BrowserRoomTransport({
      fetch: async () => new Response('{}', { status: 429, headers: { 'Retry-After': '3' } }),
    });
    await expect(transport.createRoom()).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      retryAfterMs: 3_000,
    });
  });

  it('未知のerrorコード・破損bodyはfail closedでROOM_ACCESS_UNAVAILABLEにする', async () => {
    const unknownCode = new BrowserRoomTransport({
      fetch: async () => jsonResponse({ error: 'SOMETHING_NEW' }, 500),
    });
    await expect(unknownCode.roomState('ABCDEF')).rejects.toMatchObject({
      code: 'ROOM_ACCESS_UNAVAILABLE',
    });

    const malformed200 = new BrowserRoomTransport({
      fetch: async () => jsonResponse({ type: 'room', viewerSeat: 'host', room: { code: 'ABCDEF' } }, 200),
    });
    await expect(malformed200.roomState('ABCDEF')).rejects.toMatchObject({
      code: 'ROOM_ACCESS_UNAVAILABLE',
    });
  });

  it('fetch自体が失敗したらNETWORKにする', async () => {
    const transport = new BrowserRoomTransport({
      fetch: async () => { throw new TypeError('network down'); },
    });
    await expect(transport.createRoom()).rejects.toBeInstanceOf(RoomTransportError);
    await expect(transport.createRoom()).rejects.toMatchObject({ code: 'NETWORK' });
  });
});
