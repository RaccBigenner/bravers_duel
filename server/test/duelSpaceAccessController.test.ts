import { describe, expect, it, vi } from 'vitest';
import { generateOpaqueToken } from '../src/auth/sessionCrypto';
import type {
  SessionPrincipal,
  SessionStore,
  SessionStoreCredential,
} from '../src/auth/supabaseSessionStore';
import { AUTH_CLIENT_HEADER, AUTH_CLIENT_HEADER_VALUE } from '../src/http/authRequest';
import {
  createDuelSpaceAccessRequestHandler,
  type DuelSpaceAccessBindings,
  type DuelSpaceAccessDependencies,
} from '../src/http/duelSpaceAccessController';
import type { DuelSpaceCoordinatorPort } from '../src/duelspace/duelSpaceDurableObject';
import type { DuelSpaceResponse } from '@bravers/protocol';

const ORIGIN = 'http://127.0.0.1:8787';
const ACCOUNT_ID = '33333333-4444-4555-8666-777777777777';
const SESSION_ID = '44444444-5555-4666-8777-888888888888';

const opaqueToken = (byte: number) =>
  generateOpaqueToken((bytes) => {
    bytes.fill(byte);
    return bytes;
  });

const SESSION_TOKEN = opaqueToken(8);

function keyring(keyVersion: number, byte: number): string {
  return JSON.stringify({
    activeVersion: keyVersion,
    keys: [{ keyVersion, material: opaqueToken(byte) }],
  });
}

function localBindings(): DuelSpaceAccessBindings {
  return {
    APP_ENV: 'local',
    APP_ORIGIN: ORIGIN,
    SUPABASE_URL: 'http://127.0.0.1:54321',
    SUPABASE_AUTH_KEY: 'sb_publishable_local-test',
    SUPABASE_SECRET_KEY: 'sb_secret_local-test',
    SESSION_HMAC_KEYS: keyring(1, 1),
    SESSION_ENCRYPTION_KEYS: keyring(2, 2),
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

function fakeStore(overrides: Partial<SessionStore> = {}): SessionStore {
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

const SAMPLE_RESPONSE: DuelSpaceResponse = {
  type: 'duelSpace',
  updatedAtEpochMs: 1_723_000_000_000,
  actors: [
    {
      actorId: 'npc-slash' as DuelSpaceResponse['actors'][number]['actorId'],
      actorKind: 'npc',
      displayName: '剣聖の一閃',
      portraitKey: '1-A003-USR',
      status: 'open',
      interactions: ['battle'],
    },
  ],
};

function testFlow(store = fakeStore()) {
  const createStore = vi.fn((_credential: SessionStoreCredential, _signal: AbortSignal) => store);
  const enter = vi.fn(async (): Promise<DuelSpaceResponse> => SAMPLE_RESPONSE);
  const leave = vi.fn(async (): Promise<void> => {});
  const port = { enter, leave } as unknown as DuelSpaceCoordinatorPort;
  const duelSpaceStub = vi.fn((_bindings: DuelSpaceAccessBindings) => port);
  const dependencies = { createStore, duelSpaceStub } satisfies DuelSpaceAccessDependencies;

  return {
    handle: createDuelSpaceAccessRequestHandler(dependencies),
    createStore,
    enter,
    leave,
    duelSpaceStub,
  };
}

interface RequestOptions {
  path: string;
  method?: string;
  origin?: string | null;
  fetchSite?: string | null;
  clientHeader?: string | null;
  contentType?: string | null;
  cookie?: string;
  body?: BodyInit;
  extraHeaders?: HeadersInit;
}

function req(options: RequestOptions): Request {
  const method = options.method ?? 'POST';
  const headers = new Headers(options.extraHeaders);
  if (method === 'POST') {
    if (options.origin !== null) headers.set('Origin', options.origin ?? ORIGIN);
    if (options.contentType !== null) {
      headers.set('Content-Type', options.contentType ?? 'application/json');
    }
  }
  if (options.fetchSite !== null) {
    headers.set('Sec-Fetch-Site', options.fetchSite ?? 'same-origin');
  }
  if (options.clientHeader !== null) {
    headers.set(AUTH_CLIENT_HEADER, options.clientHeader ?? AUTH_CLIENT_HEADER_VALUE);
  }
  if (options.cookie) headers.set('Cookie', options.cookie);
  return new Request(`${ORIGIN}${options.path}`, {
    method,
    headers,
    ...(method === 'POST' ? { body: options.body ?? '{}' } : {}),
  });
}

function expectPrivateNoStore(response: Response | null): void {
  expect(response?.headers.get('Cache-Control')).toBe('private, no-store');
  expect(response?.headers.get('Pragma')).toBe('no-cache');
  expect(response?.headers.get('X-Content-Type-Options')).toBe('nosniff');
}

const SESSION_COOKIE = `bd_session_local=${SESSION_TOKEN}`;

describe('OLG-400 duel space access controller', () => {
  it('未知pathは処理せずnullを返す（他コントローラへ委譲する）', async () => {
    const flow = testFlow();
    const response = await flow.handle(req({ path: '/unrelated' }), localBindings());
    expect(response).toBeNull();
  });

  it('GETは405 Allow:POSTを返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({ path: '/duelspace/enter', method: 'GET', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(405);
    expect(response?.headers.get('Allow')).toBe('POST');
  });

  it('POST /duelspace/enterはunsafe originを検査し、sessionが無ければ401を返す', async () => {
    const flow = testFlow();
    const wrongOrigin = await flow.handle(
      req({ path: '/duelspace/enter', origin: 'https://evil.example' }),
      localBindings(),
    );
    expect(wrongOrigin?.status).toBe(403);

    const noSession = await flow.handle(req({ path: '/duelspace/enter' }), localBindings());
    expect(noSession?.status).toBe(401);
    expectPrivateNoStore(noSession);
    expect(flow.enter).not.toHaveBeenCalled();
  });

  it('POST /duelspace/enterは成功時にactor一覧をそのまま返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({ path: '/duelspace/enter', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(200);
    expectPrivateNoStore(response);
    expect(await response?.json()).toEqual(SAMPLE_RESPONSE);
    expect(flow.enter).toHaveBeenCalledWith({ accountId: ACCOUNT_ID });
  });

  it('POST /duelspace/leaveは成功時に204を返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({ path: '/duelspace/leave', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(204);
    expect(flow.leave).toHaveBeenCalledWith({ accountId: ACCOUNT_ID });
  });

  it('bodyに余分なキーがあると400を返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({ path: '/duelspace/enter', cookie: SESSION_COOKIE, body: '{"extra":true}' }),
      localBindings(),
    );
    expect(response?.status).toBe(400);
    expect(flow.enter).not.toHaveBeenCalled();
  });
});
