import { describe, expect, it } from 'vitest';
import type { DeckList } from '@bravers/engine';
import {
  BrowserQueueTransport,
  QueueTransportError,
} from '../src/online/queueTransport';
import { ONLINE_CLIENT_HEADER, ONLINE_CLIENT_HEADER_VALUE } from '../src/online/matchTransport';

const DECK: DeckList = { characterIds: ['c1'], cardIds: Array(40).fill('s1') };

function queueBody(
  overrides: Partial<{ state: string; matchId: string | null; seat: string | null }> = {},
) {
  return {
    type: 'queue',
    state: overrides.state ?? 'waiting',
    matchId: overrides.matchId ?? null,
    seat: overrides.seat ?? null,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('OLG-402: queueTransport', () => {
  it('joinはsame-origin POST /queue/joinを送りQueueResponseへ解釈する', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const transport = new BrowserQueueTransport({
      fetch: async (input, init = {}) => {
        calls.push({ input: String(input), init });
        return jsonResponse(queueBody());
      },
    });
    const result = await transport.join(DECK);
    expect(result.state).toBe('waiting');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toBe('/queue/join');
    expect(calls[0]?.init).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ deck: DECK }),
      credentials: 'same-origin',
    });
    expect(new Headers(calls[0]?.init.headers).get(ONLINE_CLIENT_HEADER)).toBe(ONLINE_CLIENT_HEADER_VALUE);
  });

  it('joinはmatched状態でmatchId/seatをそのまま返す', async () => {
    const transport = new BrowserQueueTransport({
      fetch: async () =>
        jsonResponse(
          queueBody({
            state: 'matched',
            matchId: 'pvp-11111111-1111-4111-8111-111111111111',
            seat: 'first',
          }),
        ),
    });
    const result = await transport.join(DECK);
    expect(result).toEqual({
      type: 'queue',
      state: 'matched',
      matchId: 'pvp-11111111-1111-4111-8111-111111111111',
      seat: 'first',
    });
  });

  it('cancelはPOST /queue/cancelを送り204を成功として扱う', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const transport = new BrowserQueueTransport({
      fetch: async (input, init = {}) => {
        calls.push({ input: String(input), init });
        return new Response(null, { status: 204 });
      },
    });
    await transport.cancel();
    expect(calls[0]?.input).toBe('/queue/cancel');
    expect(calls[0]?.init.method).toBe('POST');
  });

  it('サーバーの{error}コードをQueueTransportErrorへ写す', async () => {
    const transport = new BrowserQueueTransport({
      fetch: async () => jsonResponse({ error: 'SESSION_REQUIRED' }, 401),
    });
    await expect(transport.join(DECK)).rejects.toMatchObject({
      code: 'SESSION_REQUIRED',
      status: 401,
    });
  });

  it('429はRetry-Afterをms換算しRATE_LIMITEDにする', async () => {
    const transport = new BrowserQueueTransport({
      fetch: async () => new Response('{}', { status: 429, headers: { 'Retry-After': '2' } }),
    });
    await expect(transport.join(DECK)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      retryAfterMs: 2_000,
    });
  });

  it('未知のerrorコード・破損bodyはfail closedでQUEUE_ACCESS_UNAVAILABLEにする', async () => {
    const unknownCode = new BrowserQueueTransport({
      fetch: async () => jsonResponse({ error: 'SOMETHING_NEW' }, 500),
    });
    await expect(unknownCode.join(DECK)).rejects.toMatchObject({
      code: 'QUEUE_ACCESS_UNAVAILABLE',
    });

    const malformed200 = new BrowserQueueTransport({
      fetch: async () => jsonResponse({ type: 'queue', state: 'matched', matchId: null, seat: null }),
    });
    await expect(malformed200.join(DECK)).rejects.toMatchObject({
      code: 'QUEUE_ACCESS_UNAVAILABLE',
    });
  });

  it('fetch自体が失敗したらNETWORKにする', async () => {
    const transport = new BrowserQueueTransport({
      fetch: async () => { throw new TypeError('network down'); },
    });
    await expect(transport.join(DECK)).rejects.toBeInstanceOf(QueueTransportError);
    await expect(transport.join(DECK)).rejects.toMatchObject({ code: 'NETWORK' });
  });

  it('statusはsame-origin POST /queue/statusを送りpresenceへ解釈する', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const transport = new BrowserQueueTransport({
      fetch: async (input, init = {}) => {
        calls.push({ input: String(input), init });
        return jsonResponse({ type: 'queueStatus', presence: 'available' });
      },
    });
    const result = await transport.status();
    expect(result).toEqual({ type: 'queueStatus', presence: 'available' });
    expect(calls[0]?.input).toBe('/queue/status');
    expect(calls[0]?.init).toMatchObject({ method: 'POST', body: '{}', credentials: 'same-origin' });
  });

  it('statusの破損bodyはfail closedでQUEUE_ACCESS_UNAVAILABLEにする', async () => {
    const transport = new BrowserQueueTransport({
      fetch: async () => jsonResponse({ type: 'queueStatus', presence: 'unknown' }),
    });
    await expect(transport.status()).rejects.toMatchObject({ code: 'QUEUE_ACCESS_UNAVAILABLE' });
  });
});
