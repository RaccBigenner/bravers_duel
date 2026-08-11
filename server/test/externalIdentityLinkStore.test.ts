import { describe, expect, it, vi } from 'vitest';
import {
  ExternalIdentityLinkStoreError,
  SupabaseExternalIdentityLinkStore,
} from '../src/auth/externalIdentityLinkStore';
import type { SessionStoreCredential } from '../src/auth/supabaseSessionStore';

const ACCOUNT_ID = '33333333-4444-4555-8666-777777777777';
const ATTEMPT_ID = '11111111-2222-4333-8444-555555555555';
const IDENTITY_ID = '55555555-6666-4777-8888-999999999999';
const SECRET = 'sb_secret_server-only-sentinel';
const STATE_DIGEST = '11'.repeat(32);
const NONCE = 'A'.repeat(43);
const CODE_VERIFIER = 'B'.repeat(43);
const credential: SessionStoreCredential = {
  environment: 'local',
  supabaseUrl: 'http://127.0.0.1:54321',
  secretKey: SECRET,
};

function json(body: unknown, status = 200): Response {
  return new Response(body === undefined ? '' : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('OLG-112 external identity link store', () => {
  it('begin_identity_link_attemptへp_プレフィクスのbodyとsecretKeyを送る', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'created', attempt_id: ATTEMPT_ID }));
    const store = new SupabaseExternalIdentityLinkStore(credential, { fetch: fetchMock });

    await expect(
      store.beginLinkAttempt({
        accountId: ACCOUNT_ID,
        provider: 'google',
        stateDigestHex: STATE_DIGEST,
        digestKeyVersion: 1,
        nonce: NONCE,
        codeVerifier: CODE_VERIFIER,
      }),
    ).resolves.toEqual({ attemptId: ATTEMPT_ID });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:54321/rest/v1/rpc/begin_identity_link_attempt');
    expect(new Headers(init.headers).get('apikey')).toBe(SECRET);
    expect(new Headers(init.headers).get('Authorization')).toBe(`Bearer ${SECRET}`);
    expect(JSON.parse(String(init.body))).toEqual({
      p_account_id: ACCOUNT_ID,
      p_provider: 'google',
      p_state_digest_hex: STATE_DIGEST,
      p_digest_key_version: 1,
      p_nonce: NONCE,
      p_code_verifier: CODE_VERIFIER,
    });
  });

  it('providerが許可外なら送信前にconfig invalidを投げる', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'created', attempt_id: ATTEMPT_ID }));
    const store = new SupabaseExternalIdentityLinkStore(credential, { fetch: fetchMock });

    await expect(
      store.beginLinkAttempt({
        accountId: ACCOUNT_ID,
        provider: 'apple' as never,
        stateDigestHex: STATE_DIGEST,
        digestKeyVersion: 1,
        nonce: NONCE,
        codeVerifier: CODE_VERIFIER,
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_LINK_STORE_CONFIG_INVALID' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('SQLのraise messageをそのままerror codeへ写す(PROVIDER_ALREADY_LINKED)', async () => {
    const fetchMock = vi.fn(async () => json({ message: 'PROVIDER_ALREADY_LINKED' }, 400));
    const store = new SupabaseExternalIdentityLinkStore(credential, { fetch: fetchMock });

    await expect(
      store.beginLinkAttempt({
        accountId: ACCOUNT_ID,
        provider: 'google',
        stateDigestHex: STATE_DIGEST,
        digestKeyVersion: 1,
        nonce: NONCE,
        codeVerifier: CODE_VERIFIER,
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_ALREADY_LINKED' });
  });

  it('未知のraise messageはunavailableへ潰す(内部reasonを漏らさない)', async () => {
    const fetchMock = vi.fn(async () => json({ message: 'internal detail leak' }, 500));
    const store = new SupabaseExternalIdentityLinkStore(credential, { fetch: fetchMock });

    await expect(
      store.beginLinkAttempt({
        accountId: ACCOUNT_ID,
        provider: 'google',
        stateDigestHex: STATE_DIGEST,
        digestKeyVersion: 1,
        nonce: NONCE,
        codeVerifier: CODE_VERIFIER,
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_LINK_STORE_UNAVAILABLE' });
  });

  it('claim_identity_link_attemptの応答をcamelCaseへ変換する', async () => {
    const fetchMock = vi.fn(async () =>
      json({
        attempt_id: ATTEMPT_ID,
        account_id: ACCOUNT_ID,
        provider: 'line',
        nonce: NONCE,
        code_verifier: CODE_VERIFIER,
      }),
    );
    const store = new SupabaseExternalIdentityLinkStore(credential, { fetch: fetchMock });

    await expect(store.claimLinkAttempt(STATE_DIGEST)).resolves.toEqual({
      attemptId: ATTEMPT_ID,
      accountId: ACCOUNT_ID,
      provider: 'line',
      nonce: NONCE,
      codeVerifier: CODE_VERIFIER,
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:54321/rest/v1/rpc/claim_identity_link_attempt');
    expect(JSON.parse(String(init.body))).toEqual({ p_state_digest_hex: STATE_DIGEST });
  });

  it('claimが見つからなければLINK_ATTEMPT_NOT_FOUNDを投げる', async () => {
    const fetchMock = vi.fn(async () => json({ message: 'LINK_ATTEMPT_NOT_FOUND' }, 400));
    const store = new SupabaseExternalIdentityLinkStore(credential, { fetch: fetchMock });

    await expect(store.claimLinkAttempt(STATE_DIGEST)).rejects.toMatchObject({
      code: 'LINK_ATTEMPT_NOT_FOUND',
    });
  });

  it('finalize_identity_linkにemail nullを渡せる', async () => {
    const fetchMock = vi.fn(async () =>
      json({
        identity_id: IDENTITY_ID,
        account_id: ACCOUNT_ID,
        provider: 'google',
        cooldown_until: '2026-08-12T00:00:00.000Z',
      }),
    );
    const store = new SupabaseExternalIdentityLinkStore(credential, { fetch: fetchMock });

    await expect(
      store.finalizeLink({
        attemptId: ATTEMPT_ID,
        issuer: 'https://accounts.google.com',
        subject: 'sub-123',
        email: null,
        emailVerified: false,
      }),
    ).resolves.toEqual({
      identityId: IDENTITY_ID,
      accountId: ACCOUNT_ID,
      provider: 'google',
      cooldownUntil: '2026-08-12T00:00:00.000Z',
    });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      p_attempt_id: ATTEMPT_ID,
      p_issuer: 'https://accounts.google.com',
      p_subject: 'sub-123',
      p_email: null,
      p_email_verified: false,
    });
  });

  it('finalizeで他accountへの衝突をIDENTITY_ALREADY_LINKED_ELSEWHEREとして伝える', async () => {
    const fetchMock = vi.fn(async () => json({ message: 'IDENTITY_ALREADY_LINKED_ELSEWHERE' }, 400));
    const store = new SupabaseExternalIdentityLinkStore(credential, { fetch: fetchMock });

    await expect(
      store.finalizeLink({
        attemptId: ATTEMPT_ID,
        issuer: 'https://accounts.google.com',
        subject: 'sub-123',
        email: 'a@example.com',
        emailVerified: true,
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_ALREADY_LINKED_ELSEWHERE' });
  });

  it('fetch自体が失敗したらUNAVAILABLEにする', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('network down');
    });
    const store = new SupabaseExternalIdentityLinkStore(credential, { fetch: fetchMock });

    await expect(store.claimLinkAttempt(STATE_DIGEST)).rejects.toMatchObject({
      code: 'IDENTITY_LINK_STORE_UNAVAILABLE',
    });
  });

  it('壊れたJSON応答はRESPONSE_INVALIDにする', async () => {
    const fetchMock = vi.fn(
      async () => new Response('not json', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    const store = new SupabaseExternalIdentityLinkStore(credential, { fetch: fetchMock });

    await expect(store.claimLinkAttempt(STATE_DIGEST)).rejects.toMatchObject({
      code: 'IDENTITY_LINK_STORE_RESPONSE_INVALID',
    });
  });

  it('宣言Content-Lengthが上限超過なら読み込む前に拒否する', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response('{}', {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Content-Length': '999999' },
        }),
    );
    const store = new SupabaseExternalIdentityLinkStore(credential, { fetch: fetchMock });

    await expect(store.claimLinkAttempt(STATE_DIGEST)).rejects.toMatchObject({
      code: 'IDENTITY_LINK_STORE_RESPONSE_INVALID',
    });
  });

  it('secretKeyの形式が不正ならconstructorで拒否する', () => {
    expect(
      () =>
        new SupabaseExternalIdentityLinkStore({
          environment: 'local',
          supabaseUrl: 'http://127.0.0.1:54321',
          secretKey: 'wrong-prefix',
        }),
    ).toThrow(ExternalIdentityLinkStoreError);
  });
});
