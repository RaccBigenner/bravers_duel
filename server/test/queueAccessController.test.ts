import { describe, expect, it, vi } from 'vitest';
import { generateOpaqueToken } from '../src/auth/sessionCrypto';
import type {
  SessionPrincipal,
  SessionStore,
  SessionStoreCredential,
} from '../src/auth/supabaseSessionStore';
import { AUTH_CLIENT_HEADER, AUTH_CLIENT_HEADER_VALUE } from '../src/http/authRequest';
import {
  createQueueAccessRequestHandler,
  type QueueAccessBindings,
  type QueueAccessDependencies,
} from '../src/http/queueAccessController';
import type {
  QueueCoordinatorPort,
  QueueJoinResult,
  QueueStatusResult,
} from '../src/queue/queueDurableObject';

const ORIGIN = 'http://127.0.0.1:8787';
const ACCOUNT_ID = '33333333-4444-4555-8666-777777777777';
const SESSION_ID = '44444444-5555-4666-8777-888888888888';
/** OLG-402残り: /queue/joinのbody検査用。中身の合法性はMatchDO側の責務なので形だけ。 */
const DUMMY_DECK = { characterIds: ['c1', 'c2', 'c3'], cardIds: Array(40).fill('s1') };
const JOIN_BODY = JSON.stringify({ deck: DUMMY_DECK });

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

function localBindings(): QueueAccessBindings {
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

const WAITING_RESULT: QueueJoinResult = { state: 'waiting', waitingSinceEpochMs: 1_723_000_000_000 };
const MATCHED_RESULT: QueueJoinResult = {
  state: 'matched',
  matchId: 'pvp-11111111-2222-4333-8444-555555555555',
  seed: 42,
  seat: 'second',
  battleStart: {
    player1: { accountId: 'aaaaaaaa-1111-4111-8111-111111111111', sessionId: 'bbbbbbbb-1111-4111-8111-111111111111', sessionVersion: 1 },
    player2: { accountId: ACCOUNT_ID, sessionId: SESSION_ID, sessionVersion: 3 },
    seed: 42,
    decks: { player1: DUMMY_DECK, player2: DUMMY_DECK },
  },
};

function testFlow(
  store = fakeStore(),
  joinResult: QueueJoinResult = WAITING_RESULT,
  statusResult: QueueStatusResult = { presence: 'none' },
) {
  const createStore = vi.fn((_credential: SessionStoreCredential, _signal: AbortSignal) => store);
  const join = vi.fn(async (): Promise<QueueJoinResult> => joinResult);
  const cancel = vi.fn(async () => ({ state: 'cancelled' }) as const);
  const status = vi.fn(async (): Promise<QueueStatusResult> => statusResult);
  const port = { join, cancel, status } as unknown as QueueCoordinatorPort;
  const queueStub = vi.fn((_bindings: QueueAccessBindings) => port);
  // OLG-402残り: joinがbattleStartを返した時だけこのコントローラが呼ぶ。既定は成功。
  const startPvpBattle = vi.fn(
    async (): Promise<
      { state: 'ready'; created: boolean } | { state: 'conflict' } | { state: 'unavailable' }
    > => ({ state: 'ready', created: true }),
  );
  const matchStub = vi.fn((_bindings: QueueAccessBindings, _matchId: string) => ({
    startPvpBattle,
  }));
  const dependencies = { createStore, queueStub, matchStub } satisfies QueueAccessDependencies;

  return {
    handle: createQueueAccessRequestHandler(dependencies),
    createStore,
    join,
    cancel,
    status,
    queueStub,
    matchStub,
    startPvpBattle,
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

describe('OLG-402 queue access controller', () => {
  it('未知pathは処理せずnullを返す（他コントローラへ委譲する）', async () => {
    const flow = testFlow();
    const response = await flow.handle(req({ path: '/unrelated' }), localBindings());
    expect(response).toBeNull();
  });

  it('GETは405 Allow:POSTを返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({ path: '/queue/join', method: 'GET', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(405);
    expect(response?.headers.get('Allow')).toBe('POST');
  });

  it('POST /queue/joinはunsafe originを検査し、sessionが無ければ401を返す', async () => {
    const flow = testFlow();
    const wrongOrigin = await flow.handle(
      req({ path: '/queue/join', origin: 'https://evil.example' }),
      localBindings(),
    );
    expect(wrongOrigin?.status).toBe(403);

    const noSession = await flow.handle(
      req({ path: '/queue/join', body: JOIN_BODY }),
      localBindings(),
    );
    expect(noSession?.status).toBe(401);
    expectPrivateNoStore(noSession);
    expect(flow.join).not.toHaveBeenCalled();
  });

  it('POST /queue/joinはdeckを必須とし、無い/形が違えば400を返す', async () => {
    const flow = testFlow();
    const noBody = await flow.handle(
      req({ path: '/queue/join', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(noBody?.status).toBe(400);
    expect(await noBody?.json()).toEqual({ error: 'AUTH_BODY_INVALID' });
    expect(flow.join).not.toHaveBeenCalled();

    const badShape = await flow.handle(
      req({
        path: '/queue/join',
        cookie: SESSION_COOKIE,
        body: JSON.stringify({ deck: { characterIds: ['c1'] } }),
      }),
      localBindings(),
    );
    expect(badShape?.status).toBe(400);
    expect(flow.join).not.toHaveBeenCalled();
  });

  it('POST /queue/joinは待機中ならstate:waitingを返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({ path: '/queue/join', cookie: SESSION_COOKIE, body: JOIN_BODY }),
      localBindings(),
    );
    expect(response?.status).toBe(200);
    expectPrivateNoStore(response);
    expect(await response?.json()).toEqual({
      type: 'queue',
      state: 'waiting',
      matchId: null,
      seat: null,
    });
    expect(flow.join).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      sessionId: SESSION_ID,
      sessionVersion: 3,
      deck: DUMMY_DECK,
    });
    // 待機中(battleStartが無い)ならMatchDOは呼ばない。
    expect(flow.matchStub).not.toHaveBeenCalled();
  });

  it('POST /queue/joinは組まれていればmatchId/seatを返し、MatchDO.startPvpBattleをrated:trueで呼ぶ', async () => {
    const flow = testFlow(fakeStore(), MATCHED_RESULT);
    const response = await flow.handle(
      req({ path: '/queue/join', cookie: SESSION_COOKIE, body: JOIN_BODY }),
      localBindings(),
    );
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({
      type: 'queue',
      state: 'matched',
      matchId: MATCHED_RESULT.state === 'matched' ? MATCHED_RESULT.matchId : null,
      seat: 'second',
    });
    if (MATCHED_RESULT.state !== 'matched') throw new Error('Expected matched');
    expect(flow.matchStub).toHaveBeenCalledWith(expect.anything(), MATCHED_RESULT.matchId);
    expect(flow.startPvpBattle).toHaveBeenCalledWith({
      player1: MATCHED_RESULT.battleStart.player1,
      player2: MATCHED_RESULT.battleStart.player2,
      seed: MATCHED_RESULT.battleStart.seed,
      decks: [MATCHED_RESULT.battleStart.decks.player1, MATCHED_RESULT.battleStart.decks.player2],
      rated: true,
    });
  });

  it('OLG-402残り: MatchDO.startPvpBattleが失敗したらqueue自体は組めていても503を返す(再送で回復)', async () => {
    const flow = testFlow(fakeStore(), MATCHED_RESULT);
    flow.startPvpBattle.mockResolvedValue({ state: 'unavailable' });
    const response = await flow.handle(
      req({ path: '/queue/join', cookie: SESSION_COOKIE, body: JOIN_BODY }),
      localBindings(),
    );
    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({ error: 'QUEUE_MATCH_START_UNAVAILABLE' });
  });

  it('POST /queue/cancelは成功時に204を返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({ path: '/queue/cancel', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(204);
    expect(flow.cancel).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      sessionId: SESSION_ID,
      sessionVersion: 3,
    });
  });

  it('POST /queue/statusはpresenceを返す(none/available)', async () => {
    const noneFlow = testFlow(fakeStore(), WAITING_RESULT, { presence: 'none' });
    const noneResponse = await noneFlow.handle(
      req({ path: '/queue/status', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(noneResponse?.status).toBe(200);
    expectPrivateNoStore(noneResponse);
    expect(await noneResponse?.json()).toEqual({ type: 'queueStatus', presence: 'none' });
    expect(noneFlow.status).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      sessionId: SESSION_ID,
      sessionVersion: 3,
    });

    const availableFlow = testFlow(fakeStore(), WAITING_RESULT, { presence: 'available' });
    const availableResponse = await availableFlow.handle(
      req({ path: '/queue/status', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(await availableResponse?.json()).toEqual({ type: 'queueStatus', presence: 'available' });
  });

  it('POST /queue/statusもsessionが無ければ401を返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(req({ path: '/queue/status' }), localBindings());
    expect(response?.status).toBe(401);
    expect(flow.status).not.toHaveBeenCalled();
  });

  it('bodyに余分なキーがあると400を返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({ path: '/queue/join', cookie: SESSION_COOKIE, body: '{"extra":true}' }),
      localBindings(),
    );
    expect(response?.status).toBe(400);
    expect(flow.join).not.toHaveBeenCalled();
  });
});
