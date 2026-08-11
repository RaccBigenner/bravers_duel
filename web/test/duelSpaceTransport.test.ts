import { describe, expect, it } from 'vitest';
import {
  BrowserDuelSpaceTransport,
  DuelSpaceTransportError,
} from '../src/online/duelSpaceTransport';
import { ONLINE_CLIENT_HEADER, ONLINE_CLIENT_HEADER_VALUE } from '../src/online/matchTransport';

function duelSpaceBody() {
  return {
    type: 'duelSpace',
    updatedAtEpochMs: 1_723_000_000_000,
    actors: [
      {
        actorId: 'npc-slash',
        actorKind: 'npc',
        displayName: '剣聖の一閃',
        portraitKey: '1-A003-USR',
        status: 'open',
        interactions: ['battle'],
      },
    ],
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('OLG-400: duelSpaceTransport', () => {
  it('enterはsame-origin POST /duelspace/enterを送りDuelSpaceResponseへ解釈する', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const transport = new BrowserDuelSpaceTransport({
      fetch: async (input, init = {}) => {
        calls.push({ input: String(input), init });
        return jsonResponse(duelSpaceBody());
      },
    });
    const result = await transport.enter();
    expect(result.actors).toHaveLength(1);
    expect(result.actors[0]?.displayName).toBe('剣聖の一閃');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toBe('/duelspace/enter');
    expect(calls[0]?.init).toMatchObject({ method: 'POST', body: '{}', credentials: 'same-origin' });
    expect(new Headers(calls[0]?.init.headers).get(ONLINE_CLIENT_HEADER)).toBe(ONLINE_CLIENT_HEADER_VALUE);
  });

  it('leaveはPOST /duelspace/leaveを送り204を成功として扱う', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const transport = new BrowserDuelSpaceTransport({
      fetch: async (input, init = {}) => {
        calls.push({ input: String(input), init });
        return new Response(null, { status: 204 });
      },
    });
    await transport.leave();
    expect(calls.map((c) => [c.input, c.init.method])).toEqual([['/duelspace/leave', 'POST']]);
  });

  it('サーバーの{error}コードをDuelSpaceTransportErrorへ写す', async () => {
    const transport = new BrowserDuelSpaceTransport({
      fetch: async () => jsonResponse({ error: 'SESSION_REQUIRED' }, 401),
    });
    await expect(transport.enter()).rejects.toMatchObject({
      code: 'SESSION_REQUIRED',
      status: 401,
    });
  });

  it('429はRetry-Afterをms換算しRATE_LIMITEDにする', async () => {
    const transport = new BrowserDuelSpaceTransport({
      fetch: async () => new Response('{}', { status: 429, headers: { 'Retry-After': '2' } }),
    });
    await expect(transport.enter()).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      retryAfterMs: 2_000,
    });
  });

  it('未知のerrorコード・破損bodyはfail closedでDUEL_SPACE_ACCESS_UNAVAILABLEにする', async () => {
    const unknownCode = new BrowserDuelSpaceTransport({
      fetch: async () => jsonResponse({ error: 'SOMETHING_NEW' }, 500),
    });
    await expect(unknownCode.enter()).rejects.toMatchObject({
      code: 'DUEL_SPACE_ACCESS_UNAVAILABLE',
    });

    const malformed200 = new BrowserDuelSpaceTransport({
      fetch: async () => jsonResponse({ type: 'duelSpace', actors: [] }, 200),
    });
    await expect(malformed200.enter()).rejects.toMatchObject({
      code: 'DUEL_SPACE_ACCESS_UNAVAILABLE',
    });
  });

  it('fetch自体が失敗したらNETWORKにする', async () => {
    const transport = new BrowserDuelSpaceTransport({
      fetch: async () => { throw new TypeError('network down'); },
    });
    await expect(transport.enter()).rejects.toBeInstanceOf(DuelSpaceTransportError);
    await expect(transport.enter()).rejects.toMatchObject({ code: 'NETWORK' });
  });
});
