import { describe, expect, it, vi } from 'vitest';
import {
  ExternalIdentityProviderError,
  buildAuthorizationUrl,
  exchangeAuthorizationCode,
  oidcProviderConfig,
  resolveProviderVerificationKey,
} from '../src/auth/externalIdentityProvider';

const STATE = 'S'.repeat(43);
const NONCE = 'N'.repeat(43);
const CODE_CHALLENGE = 'C'.repeat(43);
const CODE_VERIFIER = 'V'.repeat(43);

function base64UrlJson(value: unknown): string {
  const json = JSON.stringify(value);
  return btoa(json).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

function fakeIdToken(header: unknown): string {
  return `${base64UrlJson(header)}.${base64UrlJson({ sub: 'x' })}.sig`;
}

function json(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('OLG-112 external identity provider (Google/LINE OIDC)', () => {
  it('google/lineそれぞれの既知endpointを返す', () => {
    expect(oidcProviderConfig('google').authorizationEndpoint).toBe(
      'https://accounts.google.com/o/oauth2/v2/auth',
    );
    expect(oidcProviderConfig('line').authorizationEndpoint).toBe(
      'https://access.line.me/oauth2/v2.1/authorize',
    );
  });

  it('未知のproviderはPROVIDER_CONFIG_INVALIDを投げる', () => {
    expect(() => oidcProviderConfig('apple' as never)).toThrow(ExternalIdentityProviderError);
  });

  it('authorization URLにresponse_type=code・PKCE・state/nonceを積む', () => {
    const url = new URL(
      buildAuthorizationUrl({
        provider: 'google',
        clientId: 'client-abc',
        redirectUri: 'https://dev-play.racc.games/auth/callback/google',
        state: STATE,
        nonce: NONCE,
        codeChallenge: CODE_CHALLENGE,
      }),
    );
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('client-abc');
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://dev-play.racc.games/auth/callback/google',
    );
    expect(url.searchParams.get('state')).toBe(STATE);
    expect(url.searchParams.get('nonce')).toBe(NONCE);
    expect(url.searchParams.get('code_challenge')).toBe(CODE_CHALLENGE);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('scope')).toBe('openid email');
  });

  it('redirect_uriがhttpsでなければ拒否する', () => {
    expect(() =>
      buildAuthorizationUrl({
        provider: 'google',
        clientId: 'client-abc',
        redirectUri: 'http://dev-play.racc.games/auth/callback/google',
        state: STATE,
        nonce: NONCE,
        codeChallenge: CODE_CHALLENGE,
      }),
    ).toThrow(ExternalIdentityProviderError);
  });

  it('stateがtoken形式(43文字base64url)でなければ拒否する', () => {
    expect(() =>
      buildAuthorizationUrl({
        provider: 'google',
        clientId: 'client-abc',
        redirectUri: 'https://dev-play.racc.games/auth/callback/google',
        state: 'short',
        nonce: NONCE,
        codeChallenge: CODE_CHALLENGE,
      }),
    ).toThrow(ExternalIdentityProviderError);
  });

  it('JWKSからkid一致の鍵を1件選ぶ', async () => {
    const idToken = fakeIdToken({ alg: 'RS256', kid: 'key-1' });
    const fetchMock = vi.fn(async () =>
      json({ keys: [{ kid: 'key-0', kty: 'RSA' }, { kid: 'key-1', kty: 'RSA', n: 'x', e: 'AQAB' }] }),
    );

    const key = await resolveProviderVerificationKey('google', idToken, { fetchImpl: fetchMock });
    expect(key).toEqual({ kid: 'key-1', kty: 'RSA', n: 'x', e: 'AQAB' });
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toBe('https://www.googleapis.com/oauth2/v3/certs');
  });

  it('kidが一致する鍵が無ければPROVIDER_JWKS_KEY_NOT_FOUNDを投げる', async () => {
    const idToken = fakeIdToken({ alg: 'RS256', kid: 'missing' });
    const fetchMock = vi.fn(async () => json({ keys: [{ kid: 'key-0', kty: 'RSA' }] }));

    await expect(
      resolveProviderVerificationKey('google', idToken, { fetchImpl: fetchMock }),
    ).rejects.toMatchObject({ code: 'PROVIDER_JWKS_KEY_NOT_FOUND' });
  });

  it('id_tokenにkidが無ければJWKS fetch前にPROVIDER_RESPONSE_INVALIDを投げる', async () => {
    const idToken = fakeIdToken({ alg: 'RS256' });
    const fetchMock = vi.fn(async () => json({ keys: [] }));

    await expect(
      resolveProviderVerificationKey('google', idToken, { fetchImpl: fetchMock }),
    ).rejects.toMatchObject({ code: 'PROVIDER_RESPONSE_INVALID' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('JWKS fetchが非200ならPROVIDER_REQUEST_FAILEDを投げる', async () => {
    const idToken = fakeIdToken({ alg: 'RS256', kid: 'key-1' });
    const fetchMock = vi.fn(async () => json({ error: 'nope' }, 503));

    await expect(
      resolveProviderVerificationKey('google', idToken, { fetchImpl: fetchMock }),
    ).rejects.toMatchObject({ code: 'PROVIDER_REQUEST_FAILED' });
  });

  it('network自体が落ちたらPROVIDER_REQUEST_FAILEDを投げる', async () => {
    const idToken = fakeIdToken({ alg: 'RS256', kid: 'key-1' });
    const fetchMock = vi.fn(async () => {
      throw new Error('offline');
    });

    await expect(
      resolveProviderVerificationKey('google', idToken, { fetchImpl: fetchMock }),
    ).rejects.toMatchObject({ code: 'PROVIDER_REQUEST_FAILED' });
  });

  it('token exchangeはform-urlencodedでcode/PKCE/client_secretを送りid_tokenだけを返す', async () => {
    const fetchMock = vi.fn(async () => json({ id_token: 'header.payload.sig', access_token: 'unused' }));

    const result = await exchangeAuthorizationCode(
      {
        provider: 'line',
        clientId: 'channel-id',
        clientSecret: 'channel-secret',
        redirectUri: 'https://dev-play.racc.games/auth/callback/line',
        code: 'auth-code-xyz',
        codeVerifier: CODE_VERIFIER,
      },
      { fetchImpl: fetchMock },
    );

    expect(result).toEqual({ idToken: 'header.payload.sig' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.line.me/oauth2/v2.1/token');
    expect(new Headers(init.headers).get('Content-Type')).toBe(
      'application/x-www-form-urlencoded',
    );
    const sent = new URLSearchParams(String(init.body));
    expect(sent.get('grant_type')).toBe('authorization_code');
    expect(sent.get('code')).toBe('auth-code-xyz');
    expect(sent.get('code_verifier')).toBe(CODE_VERIFIER);
    expect(sent.get('client_id')).toBe('channel-id');
    expect(sent.get('client_secret')).toBe('channel-secret');
    expect(sent.get('redirect_uri')).toBe('https://dev-play.racc.games/auth/callback/line');
  });

  it('token endpointが非200ならPROVIDER_TOKEN_EXCHANGE_REJECTEDを投げる', async () => {
    const fetchMock = vi.fn(async () => json({ error: 'invalid_grant' }, 400));

    await expect(
      exchangeAuthorizationCode(
        {
          provider: 'google',
          clientId: 'client-abc',
          clientSecret: 'secret',
          redirectUri: 'https://dev-play.racc.games/auth/callback/google',
          code: 'code',
          codeVerifier: CODE_VERIFIER,
        },
        { fetchImpl: fetchMock },
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_TOKEN_EXCHANGE_REJECTED' });
  });

  it('応答にid_tokenが無ければPROVIDER_RESPONSE_INVALIDを投げる', async () => {
    const fetchMock = vi.fn(async () => json({ access_token: 'no-id-token-here' }));

    await expect(
      exchangeAuthorizationCode(
        {
          provider: 'google',
          clientId: 'client-abc',
          clientSecret: 'secret',
          redirectUri: 'https://dev-play.racc.games/auth/callback/google',
          code: 'code',
          codeVerifier: CODE_VERIFIER,
        },
        { fetchImpl: fetchMock },
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_RESPONSE_INVALID' });
  });

  it('code_verifierがPKCE形式でなければ送信前に拒否する', async () => {
    const fetchMock = vi.fn(async () => json({ id_token: 'x.y.z' }));

    await expect(
      exchangeAuthorizationCode(
        {
          provider: 'google',
          clientId: 'client-abc',
          clientSecret: 'secret',
          redirectUri: 'https://dev-play.racc.games/auth/callback/google',
          code: 'code',
          codeVerifier: 'too-short',
        },
        { fetchImpl: fetchMock },
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_CONFIG_INVALID' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
