import { describe, expect, it } from 'vitest';
import { BrowserStatusTransport, StatusTransportError } from '../src/online/statusTransport';
import { ONLINE_CLIENT_HEADER, ONLINE_CLIENT_HEADER_VALUE } from '../src/online/matchTransport';

function statusBody(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    type: 'serviceStatus',
    level: 'normal',
    message: null,
    disabledFeatures: [],
    updatedAtEpochMs: 0,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('OLG-407: statusTransport', () => {
  it('getはsame-origin GET /statusを送りServiceStatusResponseへ解釈する', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const transport = new BrowserStatusTransport({
      fetch: async (input, init = {}) => {
        calls.push({ input: String(input), init });
        return jsonResponse(statusBody({ level: 'congested' }));
      },
    });
    const result = await transport.get();
    expect(result.level).toBe('congested');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toBe('/status');
    expect(calls[0]?.init).toMatchObject({ method: 'GET' });
    expect(calls[0]?.init.credentials).toBeUndefined();
    expect(new Headers(calls[0]?.init.headers).get(ONLINE_CLIENT_HEADER)).toBe(ONLINE_CLIENT_HEADER_VALUE);
  });

  it('200以外はStatusTransportErrorにする', async () => {
    const transport = new BrowserStatusTransport({
      fetch: async () => jsonResponse({ error: 'SERVICE_STATUS_ACCESS_UNAVAILABLE' }, 503),
    });
    await expect(transport.get()).rejects.toMatchObject({ status: 503 });
  });

  it('破損body・スキーマ不一致はfail closedでStatusTransportErrorにする', async () => {
    const malformed = new BrowserStatusTransport({
      fetch: async () => jsonResponse({ type: 'serviceStatus', level: 'unknown' }, 200),
    });
    await expect(malformed.get()).rejects.toBeInstanceOf(StatusTransportError);
  });

  it('fetch自体が失敗したらStatusTransportErrorにする', async () => {
    const transport = new BrowserStatusTransport({
      fetch: async () => { throw new TypeError('network down'); },
    });
    await expect(transport.get()).rejects.toBeInstanceOf(StatusTransportError);
  });
});
