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

describe('OLG-305 残り: roomTransportの観戦API', () => {
  it('issueSpectatorInviteはPOST /rooms/:code/spectator-inviteを送りtokenを解釈する', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const transport = new BrowserRoomTransport({
      fetch: async (input, init = {}) => {
        calls.push({ input: String(input), init });
        return jsonResponse({ type: 'roomSpectatorInvite', code: 'ABCDEF', spectatorToken: 'A'.repeat(16) });
      },
    });
    const result = await transport.issueSpectatorInvite('abcdef');
    expect(calls[0]?.input).toBe('/rooms/abcdef/spectator-invite');
    expect(calls[0]?.init.method).toBe('POST');
    expect(result.spectatorToken).toBe('A'.repeat(16));
  });

  it('spectateはspectatorTokenをbodyに乗せPOST /rooms/:code/spectateを送る', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const transport = new BrowserRoomTransport({
      fetch: async (input, init = {}) => {
        calls.push({ input: String(input), init });
        return jsonResponse({
          type: 'roomSpectate',
          spectatorCount: 3,
          room: { code: 'ABCDEF', state: 'waiting_for_guest', matchId: null },
        });
      },
    });
    const token = 'B'.repeat(16);
    const result = await transport.spectate('abcdef', token);
    expect(calls[0]?.input).toBe('/rooms/abcdef/spectate');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ spectatorToken: token });
    expect(result.spectatorCount).toBe(3);
  });

  it('spectateProjectionはPOST /rooms/:code/spectate/projectionを送りprojection:nullも解釈する', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const transport = new BrowserRoomTransport({
      fetch: async (input, init = {}) => {
        calls.push({ input: String(input), init });
        return jsonResponse({ type: 'roomSpectatorProjection', projection: null });
      },
    });
    const token = 'C'.repeat(16);
    const result = await transport.spectateProjection('abcdef', token);
    expect(calls[0]?.input).toBe('/rooms/abcdef/spectate/projection');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ spectatorToken: token });
    expect(result.projection).toBeNull();
  });

  it('観戦系エンドポイントもサーバーの{error}コードを写す(ROOM_SPECTATE_FULL等)', async () => {
    const transport = new BrowserRoomTransport({
      fetch: async () => jsonResponse({ error: 'ROOM_SPECTATE_FULL' }, 409),
    });
    await expect(transport.spectate('ABCDEF', 'D'.repeat(16))).rejects.toMatchObject({
      code: 'ROOM_SPECTATE_FULL',
      status: 409,
    });
  });
});
