import { describe, expect, it } from 'vitest';
import {
  BrowserIdentityLinkTransport,
  IdentityLinkTransportError,
} from '../src/online/identityLinkTransport';
import { ONLINE_CLIENT_HEADER, ONLINE_CLIENT_HEADER_VALUE } from '../src/online/matchTransport';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('OLG-112: identityLinkTransport', () => {
  it('startはsame-origin POST /auth/link/{provider}/startを送りredirectUrlへ解釈する', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const transport = new BrowserIdentityLinkTransport({
      fetch: async (input, init = {}) => {
        calls.push({ input: String(input), init });
        return jsonResponse({ redirectUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=abc' });
      },
    });
    const result = await transport.start('google');
    expect(result).toEqual({ redirectUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=abc' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toBe('/auth/link/google/start');
    expect(calls[0]?.init).toMatchObject({ method: 'POST', body: '{}', credentials: 'same-origin' });
    expect(new Headers(calls[0]?.init.headers).get(ONLINE_CLIENT_HEADER)).toBe(ONLINE_CLIENT_HEADER_VALUE);
    expect(new Headers(calls[0]?.init.headers).get('Content-Type')).toBe('application/json');
  });

  it('providerごとに正しいpathを組み立てる', async () => {
    const calls: string[] = [];
    const transport = new BrowserIdentityLinkTransport({
      fetch: async (input) => {
        calls.push(String(input));
        return jsonResponse({ redirectUrl: 'https://access.line.me/oauth2/v2.1/authorize?state=abc' });
      },
    });
    await transport.start('line');
    expect(calls).toEqual(['/auth/link/line/start']);
  });

  it('サーバーの{error}コードをIdentityLinkTransportErrorへ写す', async () => {
    const transport = new BrowserIdentityLinkTransport({
      fetch: async () => jsonResponse({ error: 'SESSION_REQUIRED' }, 401),
    });
    await expect(transport.start('google')).rejects.toMatchObject({
      code: 'SESSION_REQUIRED',
      status: 401,
    });
  });

  it('重複linkは409 PROVIDER_ALREADY_LINKEDとして写す', async () => {
    const transport = new BrowserIdentityLinkTransport({
      fetch: async () => jsonResponse({ error: 'PROVIDER_ALREADY_LINKED' }, 409),
    });
    await expect(transport.start('google')).rejects.toMatchObject({
      code: 'PROVIDER_ALREADY_LINKED',
      status: 409,
    });
  });

  it('client未設定は503 PROVIDER_LINK_UNAVAILABLEとして写す', async () => {
    const transport = new BrowserIdentityLinkTransport({
      fetch: async () => jsonResponse({ error: 'PROVIDER_LINK_UNAVAILABLE' }, 503),
    });
    await expect(transport.start('line')).rejects.toMatchObject({
      code: 'PROVIDER_LINK_UNAVAILABLE',
      status: 503,
    });
  });

  it('429はRetry-Afterをms換算しRATE_LIMITEDにする', async () => {
    const transport = new BrowserIdentityLinkTransport({
      fetch: async () => new Response('{}', { status: 429, headers: { 'Retry-After': '2' } }),
    });
    await expect(transport.start('google')).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      retryAfterMs: 2_000,
    });
  });

  it('未知のerrorコードはfail closedでIDENTITY_LINK_UNAVAILABLEにする', async () => {
    const transport = new BrowserIdentityLinkTransport({
      fetch: async () => jsonResponse({ error: 'SOMETHING_NEW' }, 500),
    });
    await expect(transport.start('google')).rejects.toMatchObject({
      code: 'IDENTITY_LINK_UNAVAILABLE',
    });
  });

  it('redirectUrlが欠落/非string/http/巨大なら200でもfail closedにする', async () => {
    const missing = new BrowserIdentityLinkTransport({
      fetch: async () => jsonResponse({}),
    });
    await expect(missing.start('google')).rejects.toMatchObject({ code: 'IDENTITY_LINK_UNAVAILABLE' });

    const notHttps = new BrowserIdentityLinkTransport({
      fetch: async () => jsonResponse({ redirectUrl: 'http://accounts.google.com/authorize' }),
    });
    await expect(notHttps.start('google')).rejects.toMatchObject({ code: 'IDENTITY_LINK_UNAVAILABLE' });

    const notAUrl = new BrowserIdentityLinkTransport({
      fetch: async () => jsonResponse({ redirectUrl: 'javascript:alert(1)' }),
    });
    await expect(notAUrl.start('google')).rejects.toMatchObject({ code: 'IDENTITY_LINK_UNAVAILABLE' });

    const tooLong = new BrowserIdentityLinkTransport({
      fetch: async () => jsonResponse({ redirectUrl: `https://accounts.google.com/${'a'.repeat(2048)}` }),
    });
    await expect(tooLong.start('google')).rejects.toMatchObject({ code: 'IDENTITY_LINK_UNAVAILABLE' });
  });

  it('fetch自体が失敗したらNETWORKにする', async () => {
    const transport = new BrowserIdentityLinkTransport({
      fetch: async () => { throw new TypeError('network down'); },
    });
    await expect(transport.start('google')).rejects.toBeInstanceOf(IdentityLinkTransportError);
    await expect(transport.start('google')).rejects.toMatchObject({ code: 'NETWORK' });
  });
});
