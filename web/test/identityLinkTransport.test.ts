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

const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&state=xyz';

describe('OLG-112: identityLinkTransport', () => {
  it('startはsame-origin POST /auth/link/{provider}/startを送りredirectUrlを返す', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const transport = new BrowserIdentityLinkTransport({
      fetch: async (input, init = {}) => {
        calls.push({ input: String(input), init });
        return jsonResponse({ redirectUrl: AUTHORIZE_URL });
      },
    });
    const result = await transport.start('google');
    expect(result).toEqual({ redirectUrl: AUTHORIZE_URL });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toBe('/auth/link/google/start');
    expect(calls[0]?.init).toMatchObject({ method: 'POST', body: '{}', credentials: 'same-origin' });
    expect(new Headers(calls[0]?.init.headers).get(ONLINE_CLIENT_HEADER)).toBe(ONLINE_CLIENT_HEADER_VALUE);
  });

  it('providerごとに正しいpathを叩く', async () => {
    const calls: string[] = [];
    const transport = new BrowserIdentityLinkTransport({
      fetch: async (input) => {
        calls.push(String(input));
        return jsonResponse({ redirectUrl: AUTHORIZE_URL });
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

  it('PROVIDER_ALREADY_LINKED(409)をそのまま伝える', async () => {
    const transport = new BrowserIdentityLinkTransport({
      fetch: async () => jsonResponse({ error: 'PROVIDER_ALREADY_LINKED' }, 409),
    });
    await expect(transport.start('google')).rejects.toMatchObject({
      code: 'PROVIDER_ALREADY_LINKED',
      status: 409,
    });
  });

  it('PROVIDER_LINK_UNAVAILABLE(503、実OAuth client未設定)をそのまま伝える', async () => {
    const transport = new BrowserIdentityLinkTransport({
      fetch: async () => jsonResponse({ error: 'PROVIDER_LINK_UNAVAILABLE' }, 503),
    });
    await expect(transport.start('line')).rejects.toMatchObject({
      code: 'PROVIDER_LINK_UNAVAILABLE',
      status: 503,
    });
  });

  it('未知のerrorコード・破損bodyはfail closedでIDENTITY_LINK_UNAVAILABLEにする', async () => {
    const unknownCode = new BrowserIdentityLinkTransport({
      fetch: async () => jsonResponse({ error: 'SOMETHING_NEW' }, 500),
    });
    await expect(unknownCode.start('google')).rejects.toMatchObject({
      code: 'IDENTITY_LINK_UNAVAILABLE',
    });

    const malformed200 = new BrowserIdentityLinkTransport({
      fetch: async () => jsonResponse({ notRedirectUrl: true }),
    });
    await expect(malformed200.start('google')).rejects.toMatchObject({
      code: 'IDENTITY_LINK_UNAVAILABLE',
    });
  });

  it('redirectUrlがhttps以外(javascript:等)ならfail closedで拒否する', async () => {
    const transport = new BrowserIdentityLinkTransport({
      fetch: async () => jsonResponse({ redirectUrl: 'javascript:alert(1)' }),
    });
    await expect(transport.start('google')).rejects.toMatchObject({
      code: 'IDENTITY_LINK_UNAVAILABLE',
    });
  });

  it('redirectUrlが壊れたURL文字列ならfail closedで拒否する', async () => {
    const transport = new BrowserIdentityLinkTransport({
      fetch: async () => jsonResponse({ redirectUrl: 'not a url' }),
    });
    await expect(transport.start('google')).rejects.toMatchObject({
      code: 'IDENTITY_LINK_UNAVAILABLE',
    });
  });

  it('fetch自体が失敗したらNETWORKにする', async () => {
    const transport = new BrowserIdentityLinkTransport({
      fetch: async () => { throw new TypeError('network down'); },
    });
    await expect(transport.start('google')).rejects.toBeInstanceOf(IdentityLinkTransportError);
    await expect(transport.start('google')).rejects.toMatchObject({ code: 'NETWORK' });
  });
});
