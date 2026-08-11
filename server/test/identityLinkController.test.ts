import { describe, expect, it, vi } from 'vitest';
import { generateOpaqueToken } from '../src/auth/sessionCrypto';
import type {
  SessionPrincipal,
  SessionStore,
  SessionStoreCredential,
} from '../src/auth/supabaseSessionStore';
import { AUTH_CLIENT_HEADER, AUTH_CLIENT_HEADER_VALUE } from '../src/http/authRequest';
import {
  createIdentityLinkRequestHandler,
  type IdentityLinkAccessBindings,
  type IdentityLinkAccessDependencies,
} from '../src/http/identityLinkController';
import {
  ExternalIdentityLinkError,
} from '../src/auth/externalIdentityLinking';
import { ExternalIdentityProviderError } from '../src/auth/externalIdentityProvider';
import {
  ExternalIdentityLinkStoreError,
  type ExternalIdentityLinkStore,
} from '../src/auth/externalIdentityLinkStore';

const ORIGIN = 'http://127.0.0.1:8787';
const ACCOUNT_ID = '33333333-4444-4555-8666-777777777777';
const SESSION_ID = '44444444-5555-4666-8777-888888888888';
const ATTEMPT_ID = '55555555-6666-4777-8888-999999999999';

const opaqueToken = (byte: number) =>
  generateOpaqueToken((bytes) => {
    bytes.fill(byte);
    return bytes;
  });

const SESSION_TOKEN = opaqueToken(8);
const STATE_TOKEN = opaqueToken(20);
const NONCE_TOKEN = opaqueToken(30);
const CODE_VERIFIER = opaqueToken(40);

function keyring(keyVersion: number, byte: number): string {
  return JSON.stringify({
    activeVersion: keyVersion,
    keys: [{ keyVersion, material: opaqueToken(byte) }],
  });
}

function localBindings(
  overrides: Partial<IdentityLinkAccessBindings> = {},
): IdentityLinkAccessBindings {
  return {
    APP_ENV: 'local',
    APP_ORIGIN: ORIGIN,
    SUPABASE_URL: 'http://127.0.0.1:54321',
    SUPABASE_AUTH_KEY: 'sb_publishable_local-test',
    SUPABASE_SECRET_KEY: 'sb_secret_local-test',
    SESSION_HMAC_KEYS: keyring(1, 1),
    SESSION_ENCRYPTION_KEYS: keyring(2, 2),
    GOOGLE_LINK_CLIENT_ID: 'google-client-id',
    GOOGLE_LINK_CLIENT_SECRET: 'google-client-secret',
    LINE_LINK_CLIENT_ID: 'line-client-id',
    LINE_LINK_CLIENT_SECRET: 'line-client-secret',
    ...overrides,
  };
}

const principal: SessionPrincipal = {
  sessionId: SESSION_ID,
  accountId: ACCOUNT_ID,
  sessionVersion: 3,
  credentialState: 'CURRENT',
  credentialKeyVersion: 1,
  idleExpiresAt: '2026-10-30T00:00:00Z',
  absoluteExpiresAt: '2027-08-01T00:00:00Z',
};

function fakeSessionStore(overrides: Partial<SessionStore> = {}): SessionStore {
  return {
    createBootstrap: vi.fn(async () => ({ attemptId: SESSION_ID })),
    claimBootstrap: vi.fn(async () => ({ state: 'invalid' }) as const),
    claimBootstrapCandidates: vi.fn(async () => ({ state: 'invalid' }) as const),
    releaseBootstrapClaim: vi.fn(async () => true),
    resetBootstrapAfterAuthDelete: vi.fn(async () => false),
    completeGuestSession: vi.fn(async () => ({ state: 'invalid' }) as const),
    resolveSession: vi.fn(async () => null),
    resolveSessionCandidates: vi.fn(async () => principal),
    validateSessionVersion: vi.fn(async () => false),
    revokeSession: vi.fn(async () => null),
    ...overrides,
  };
}

const CLAIMED = Object.freeze({
  attemptId: ATTEMPT_ID,
  accountId: ACCOUNT_ID,
  provider: 'google' as const,
  nonce: NONCE_TOKEN,
  codeVerifier: CODE_VERIFIER,
});

function fakeLinkStore(overrides: Partial<ExternalIdentityLinkStore> = {}): ExternalIdentityLinkStore {
  return {
    beginLinkAttempt: vi.fn(async () => ({ attemptId: ATTEMPT_ID })),
    claimLinkAttempt: vi.fn(async () => ({ ...CLAIMED })),
    finalizeLink: vi.fn(async () => ({
      identityId: '66666666-7777-4888-9999-aaaaaaaaaaaa',
      accountId: ACCOUNT_ID,
      provider: 'google' as const,
      cooldownUntil: '2026-08-12T01:00:00Z',
    })),
    ...overrides,
  };
}

function testFlow(options: {
  sessionStore?: SessionStore;
  linkStore?: ExternalIdentityLinkStore;
  dependencyOverrides?: Partial<IdentityLinkAccessDependencies>;
} = {}) {
  const sessionStore = options.sessionStore ?? fakeSessionStore();
  const linkStore = options.linkStore ?? fakeLinkStore();
  const createSessionStore = vi.fn((_c: SessionStoreCredential, _s: AbortSignal) => sessionStore);
  const createLinkStore = vi.fn((_c: SessionStoreCredential, _s: AbortSignal) => linkStore);
  const dependencies: IdentityLinkAccessDependencies = {
    createSessionStore,
    createLinkStore,
    generatePkceCodeVerifier: vi.fn(() => CODE_VERIFIER),
    generateLinkAttemptToken: vi
      .fn()
      .mockReturnValueOnce(NONCE_TOKEN)
      .mockReturnValueOnce(STATE_TOKEN)
      .mockReturnValue(STATE_TOKEN),
    pkceCodeChallengeS256: vi.fn(async () => 'stub-code-challenge'),
    buildAuthorizationUrl: vi.fn(
      (params) => `https://provider.example/authorize?provider=${params.provider}&client_id=${params.clientId}`,
    ),
    exchangeAuthorizationCode: vi.fn(async () => ({ idToken: 'stub-id-token' })),
    resolveProviderVerificationKey: vi.fn(async () => ({ kty: 'RSA' }) as JsonWebKey),
    verifyOidcIdToken: vi.fn(async () => ({
      provider: 'google' as const,
      issuer: 'https://accounts.google.com',
      subject: 'external-subject-1',
      audience: 'google-client-id',
      expiresAtEpochSeconds: 2_000_000_000,
      email: 'player@example.com',
      emailVerified: true,
    })),
    now: () => new Date('2026-08-12T00:00:00Z'),
    ...options.dependencyOverrides,
  };
  return {
    handle: createIdentityLinkRequestHandler(dependencies),
    createSessionStore,
    createLinkStore,
    dependencies,
  };
}

interface StartRequestOptions {
  path?: string;
  origin?: string | null;
  fetchSite?: string | null;
  clientHeader?: string | null;
  contentType?: string | null;
  cookie?: string;
  body?: BodyInit;
}

function startReq(options: StartRequestOptions = {}): Request {
  const headers = new Headers();
  if (options.origin !== null) headers.set('Origin', options.origin ?? ORIGIN);
  if (options.contentType !== null) {
    headers.set('Content-Type', options.contentType ?? 'application/json');
  }
  if (options.fetchSite !== null) headers.set('Sec-Fetch-Site', options.fetchSite ?? 'same-origin');
  if (options.clientHeader !== null) {
    headers.set(AUTH_CLIENT_HEADER, options.clientHeader ?? AUTH_CLIENT_HEADER_VALUE);
  }
  if (options.cookie) headers.set('Cookie', options.cookie);
  return new Request(`${ORIGIN}${options.path ?? '/auth/link/google/start'}`, {
    method: 'POST',
    headers,
    body: options.body ?? '{}',
  });
}

function callbackReq(query: string, path = '/auth/link/google/callback'): Request {
  return new Request(`${ORIGIN}${path}${query}`, { method: 'GET' });
}

const SESSION_COOKIE = `bd_session_local=${SESSION_TOKEN}`;

describe('OLG-112 identity link controller: POST /auth/link/{provider}/start', () => {
  it('未知pathは処理せずnullを返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(new Request(`${ORIGIN}/unrelated`), localBindings());
    expect(response).toBeNull();
  });

  it('未知providerは処理せずnullを返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      startReq({ path: '/auth/link/twitter/start' }),
      localBindings(),
    );
    expect(response).toBeNull();
  });

  it('GETは405 Allow:POSTを返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      new Request(`${ORIGIN}/auth/link/google/start`, { method: 'GET' }),
      localBindings(),
    );
    expect(response?.status).toBe(405);
    expect(response?.headers.get('Allow')).toBe('POST');
  });

  it('unsafe origin検査を通らなければ403を返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      startReq({ origin: 'https://evil.example', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(403);
  });

  it('bodyに余分なキーがあると400を返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      startReq({ cookie: SESSION_COOKIE, body: JSON.stringify({ extra: true }) }),
      localBindings(),
    );
    expect(response?.status).toBe(400);
  });

  it('providerのOAuth clientが未設定なら503 PROVIDER_LINK_UNAVAILABLEを返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      startReq({ cookie: SESSION_COOKIE }),
      localBindings({ GOOGLE_LINK_CLIENT_ID: undefined, GOOGLE_LINK_CLIENT_SECRET: undefined }),
    );
    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({ error: 'PROVIDER_LINK_UNAVAILABLE' });
    expect(flow.createLinkStore).not.toHaveBeenCalled();
  });

  it('sessionが無ければ401を返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(startReq(), localBindings());
    expect(response?.status).toBe(401);
  });

  it('成功時はPKCE/state/nonceを作りbeginLinkAttemptへ渡し、authorize URLを200で返す', async () => {
    const linkStore = fakeLinkStore();
    const flow = testFlow({ linkStore });
    const response = await flow.handle(startReq({ cookie: SESSION_COOKIE }), localBindings());
    expect(response?.status).toBe(200);
    expect(response?.headers.get('Cache-Control')).toBe('private, no-store');
    const body = (await response?.json()) as { redirectUrl: string };
    expect(body.redirectUrl).toContain('provider=google');
    expect(body.redirectUrl).toContain('client_id=google-client-id');

    expect(linkStore.beginLinkAttempt).toHaveBeenCalledTimes(1);
    const call = (linkStore.beginLinkAttempt as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.accountId).toBe(ACCOUNT_ID);
    expect(call.provider).toBe('google');
    expect(call.nonce).toBe(NONCE_TOKEN);
    expect(call.codeVerifier).toBe(CODE_VERIFIER);
    expect(typeof call.stateDigestHex).toBe('string');
    expect(call.stateDigestHex).toMatch(/^[0-9a-f]{64}$/);
  });

  it('既に連携済みならbeginLinkAttemptのPROVIDER_ALREADY_LINKEDを409で返す', async () => {
    const linkStore = fakeLinkStore({
      beginLinkAttempt: vi.fn(async () => {
        throw new ExternalIdentityLinkStoreError('PROVIDER_ALREADY_LINKED');
      }),
    });
    const flow = testFlow({ linkStore });
    const response = await flow.handle(startReq({ cookie: SESSION_COOKIE }), localBindings());
    expect(response?.status).toBe(409);
    expect(await response?.json()).toEqual({ error: 'PROVIDER_ALREADY_LINKED' });
  });

  it('storeが利用不能なら503を返す', async () => {
    const linkStore = fakeLinkStore({
      beginLinkAttempt: vi.fn(async () => {
        throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_UNAVAILABLE');
      }),
    });
    const flow = testFlow({ linkStore });
    const response = await flow.handle(startReq({ cookie: SESSION_COOKIE }), localBindings());
    expect(response?.status).toBe(503);
  });
});

describe('OLG-112 identity link controller: GET /auth/link/{provider}/callback', () => {
  function query(overrides: Record<string, string | null> = {}): string {
    const params = new URLSearchParams({ code: 'auth-code-1', state: STATE_TOKEN, ...overrides } as Record<string, string>);
    for (const [key, value] of Object.entries(overrides)) {
      if (value === null) params.delete(key);
    }
    return `?${params.toString()}`;
  }

  it('POSTは405 Allow:GETを返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      new Request(`${ORIGIN}/auth/link/google/callback`, { method: 'POST' }),
      localBindings(),
    );
    expect(response?.status).toBe(405);
    expect(response?.headers.get('Allow')).toBe('GET');
  });

  it('originが異なるcallback requestは403を返す(redirectしない)', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      new Request(`https://evil.example/auth/link/google/callback${query()}`, { method: 'GET' }),
      localBindings(),
    );
    expect(response?.status).toBe(403);
  });

  it('providerがerrorを返した場合はidentityLink=errorへredirectする', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      callbackReq(query({ error: 'access_denied', state: STATE_TOKEN })),
      localBindings(),
    );
    expect(response?.status).toBe(302);
    const location = new URL(response!.headers.get('Location')!);
    expect(location.origin).toBe(ORIGIN);
    expect(location.searchParams.get('identityLink')).toBe('error');
    expect(location.searchParams.get('code')).toBe('PROVIDER_DENIED');
  });

  it('codeまたはstateの形が不正ならAUTH_CALLBACK_INVALIDへredirectする', async () => {
    const flow = testFlow();
    const response = await flow.handle(callbackReq(query({ state: 'short' })), localBindings());
    const location = new URL(response!.headers.get('Location')!);
    expect(location.searchParams.get('code')).toBe('AUTH_CALLBACK_INVALID');
  });

  it('providerのOAuth clientが未設定ならPROVIDER_LINK_UNAVAILABLEへredirectする', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      callbackReq(query()),
      localBindings({ GOOGLE_LINK_CLIENT_ID: undefined, GOOGLE_LINK_CLIENT_SECRET: undefined }),
    );
    const location = new URL(response!.headers.get('Location')!);
    expect(location.searchParams.get('code')).toBe('PROVIDER_LINK_UNAVAILABLE');
  });

  it('claimが見つからなければLINK_ATTEMPT_NOT_FOUNDへredirectする', async () => {
    const linkStore = fakeLinkStore({
      claimLinkAttempt: vi.fn(async () => {
        throw new ExternalIdentityLinkStoreError('LINK_ATTEMPT_NOT_FOUND');
      }),
    });
    const flow = testFlow({ linkStore });
    const response = await flow.handle(callbackReq(query()), localBindings());
    const location = new URL(response!.headers.get('Location')!);
    expect(location.searchParams.get('code')).toBe('LINK_ATTEMPT_NOT_FOUND');
  });

  it('claimしたproviderがpathと異なればLINK_ATTEMPT_NOT_FOUNDへredirectする', async () => {
    const linkStore = fakeLinkStore({
      claimLinkAttempt: vi.fn(async () => ({ ...CLAIMED, provider: 'line' as const })),
    });
    const flow = testFlow({ linkStore });
    const response = await flow.handle(callbackReq(query()), localBindings());
    const location = new URL(response!.headers.get('Location')!);
    expect(location.searchParams.get('code')).toBe('LINK_ATTEMPT_NOT_FOUND');
  });

  it('token交換が失敗したらprovider errorのcodeへredirectする', async () => {
    const flow = testFlow({
      dependencyOverrides: {
        exchangeAuthorizationCode: vi.fn(async () => {
          throw new ExternalIdentityProviderError('PROVIDER_TOKEN_EXCHANGE_REJECTED');
        }),
      },
    });
    const response = await flow.handle(callbackReq(query()), localBindings());
    const location = new URL(response!.headers.get('Location')!);
    expect(location.searchParams.get('code')).toBe('PROVIDER_TOKEN_EXCHANGE_REJECTED');
  });

  it('id_token検証が失敗したらそのcodeへredirectする', async () => {
    const flow = testFlow({
      dependencyOverrides: {
        verifyOidcIdToken: vi.fn(async () => {
          throw new ExternalIdentityLinkError('OIDC_NONCE_MISMATCH');
        }),
      },
    });
    const response = await flow.handle(callbackReq(query()), localBindings());
    const location = new URL(response!.headers.get('Location')!);
    expect(location.searchParams.get('code')).toBe('OIDC_NONCE_MISMATCH');
  });

  it('他accountに既に連携済みならfinalizeのIDENTITY_ALREADY_LINKED_ELSEWHEREへredirectする', async () => {
    const linkStore = fakeLinkStore({
      finalizeLink: vi.fn(async () => {
        throw new ExternalIdentityLinkStoreError('IDENTITY_ALREADY_LINKED_ELSEWHERE');
      }),
    });
    const flow = testFlow({ linkStore });
    const response = await flow.handle(callbackReq(query()), localBindings());
    const location = new URL(response!.headers.get('Location')!);
    expect(location.searchParams.get('code')).toBe('IDENTITY_ALREADY_LINKED_ELSEWHERE');
  });

  it('成功時はtoken等を含まずidentityLink=successへredirectし、finalizeLinkへverified claimsを渡す', async () => {
    const linkStore = fakeLinkStore();
    const flow = testFlow({ linkStore });
    const response = await flow.handle(callbackReq(query()), localBindings());
    expect(response?.status).toBe(302);
    const location = new URL(response!.headers.get('Location')!);
    expect(location.origin).toBe(ORIGIN);
    expect(location.searchParams.get('identityLink')).toBe('success');
    expect(location.searchParams.get('provider')).toBe('google');
    expect(location.toString()).not.toMatch(/token|secret/i);

    expect(linkStore.finalizeLink).toHaveBeenCalledTimes(1);
    const call = (linkStore.finalizeLink as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.attemptId).toBe(ATTEMPT_ID);
    expect(call.issuer).toBe('https://accounts.google.com');
    expect(call.subject).toBe('external-subject-1');
    expect(call.email).toBe('player@example.com');
    expect(call.emailVerified).toBe(true);
  });
});
