import { describe, expect, it, vi } from 'vitest';
import { generateOpaqueToken } from '../src/auth/sessionCrypto';
import type {
  SessionPrincipal,
  SessionStore,
  SessionStoreCredential,
} from '../src/auth/supabaseSessionStore';
import { AUTH_CLIENT_HEADER, AUTH_CLIENT_HEADER_VALUE } from '../src/http/authRequest';
import {
  createRoomAccessRequestHandler,
  type RoomAccessBindings,
  type RoomAccessDependencies,
} from '../src/http/roomAccessController';
import type {
  RoomCoordinatorPort,
  RoomCreateResult,
  RoomJoinResult,
  RoomReadResult,
  RoomReadyResult,
  RoomSpectateJoinResult,
  RoomSpectatorInviteResult,
} from '../src/room/roomCoordinatorDurableObject';

const ORIGIN = 'http://127.0.0.1:8787';
const ACCOUNT_ID = '33333333-4444-4555-8666-777777777777';
const SESSION_ID = '44444444-5555-4666-8777-888888888888';
const ROOM_CODE = 'ABCDEF';
const SPECTATOR_TOKEN = 'ABCDEFGHJKMNPQRS';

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

function localBindings(): RoomAccessBindings {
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

function testFlow(store = fakeStore(), randomRoomCode: () => string = () => ROOM_CODE) {
  const createStore = vi.fn((_credential: SessionStoreCredential, _signal: AbortSignal) => store);
  const createRoom = vi.fn(async (): Promise<RoomCreateResult> => ({
    state: 'created',
    created: true,
    room: { state: 'waiting_for_guest', hostReady: false, guestReady: false, matchId: null },
    seed: null,
  }));
  const joinRoom = vi.fn(async (): Promise<RoomJoinResult> => ({
    state: 'joined',
    created: true,
    room: { state: 'waiting_for_ready', hostReady: false, guestReady: false, matchId: null },
    seed: null,
  }));
  const markReady = vi.fn(async (): Promise<RoomReadyResult> => ({
    state: 'updated',
    seat: 'host',
    room: { state: 'waiting_for_ready', hostReady: true, guestReady: false, matchId: null },
    seed: null,
  }));
  const readRoom = vi.fn(async (): Promise<RoomReadResult> => ({
    state: 'found',
    seat: 'host',
    room: { state: 'waiting_for_guest', hostReady: false, guestReady: false, matchId: null },
    seed: null,
  }));
  const issueSpectatorInvite = vi.fn(async (): Promise<RoomSpectatorInviteResult> => ({
    state: 'issued',
    spectatorToken: SPECTATOR_TOKEN,
  }));
  const joinAsSpectator = vi.fn(async (): Promise<RoomSpectateJoinResult> => ({
    state: 'joined',
    spectatorCount: 1,
    room: { state: 'waiting_for_ready', matchId: null },
  }));
  const port = {
    createRoom,
    joinRoom,
    markReady,
    readRoom,
    issueSpectatorInvite,
    joinAsSpectator,
  } as unknown as RoomCoordinatorPort;
  const roomStub = vi.fn((_bindings: RoomAccessBindings, _code: string) => port);
  const dependencies = {
    createStore,
    roomStub,
    randomRoomCode,
  } satisfies RoomAccessDependencies;

  return {
    handle: createRoomAccessRequestHandler(dependencies),
    createStore,
    createRoom,
    joinRoom,
    markReady,
    readRoom,
    issueSpectatorInvite,
    joinAsSpectator,
    roomStub,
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

describe('OLG-300 room access controller', () => {
  it('未知pathは処理せずnullを返す（他コントローラへ委譲する）', async () => {
    const flow = testFlow();
    const response = await flow.handle(req({ path: '/unrelated' }), localBindings());
    expect(response).toBeNull();
  });

  it('POST /roomsはunsafe originを検査し、sessionが無ければ401を返す', async () => {
    const flow = testFlow();
    const wrongOrigin = await flow.handle(
      req({ path: '/rooms', origin: 'https://evil.example' }),
      localBindings(),
    );
    expect(wrongOrigin?.status).toBe(403);

    const noSession = await flow.handle(req({ path: '/rooms' }), localBindings());
    expect(noSession?.status).toBe(401);
    expectPrivateNoStore(noSession);
    expect(flow.createRoom).not.toHaveBeenCalled();
  });

  it('GET /rooms/:codeはsafe requestとして扱いPOSTは拒否する', async () => {
    const flow = testFlow();
    const wrongMethod = await flow.handle(
      req({ path: `/rooms/${ROOM_CODE}`, method: 'PUT', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(wrongMethod?.status).toBe(405);
    expect(wrongMethod?.headers.get('Allow')).toBe('GET');
  });

  it('POST /roomsは新規room作成をhost視点で201返し、protocol形DTOへ整形する', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({ path: '/rooms', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(201);
    expectPrivateNoStore(response);
    expect(await response?.json()).toEqual({
      type: 'room',
      viewerSeat: 'host',
      room: {
        code: ROOM_CODE,
        state: 'waiting_for_guest',
        hostReady: false,
        guestReady: false,
        matchId: null,
      },
    });
    expect(flow.createRoom).toHaveBeenCalledWith({
      code: ROOM_CODE,
      accountId: ACCOUNT_ID,
      sessionId: SESSION_ID,
      sessionVersion: 3,
    });
  });

  it('POST /roomsはcode衝突を引き直し、上限に達したらROOM_CODE_EXHAUSTEDを返す', async () => {
    const codes = ['AAAAAA', 'BBBBBB', 'CCCCCC', 'DDDDDD', 'EEEEEE'];
    let index = 0;
    const flow = testFlow(fakeStore(), () => codes[index++]!);
    flow.createRoom.mockResolvedValue({ state: 'collision' });

    const response = await flow.handle(
      req({ path: '/rooms', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({ error: 'ROOM_CODE_EXHAUSTED' });
    expect(flow.createRoom).toHaveBeenCalledTimes(5);
  });

  it('POST /rooms/:code/joinはnot_found/self_join/fullをそれぞれのHTTP codeへ写す', async () => {
    const notFound = testFlow();
    notFound.joinRoom.mockResolvedValue({ state: 'not_found' });
    const notFoundResponse = await notFound.handle(
      req({ path: `/rooms/${ROOM_CODE}/join`, cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(notFoundResponse?.status).toBe(404);
    expect(await notFoundResponse?.json()).toEqual({ error: 'ROOM_NOT_FOUND' });

    const selfJoin = testFlow();
    selfJoin.joinRoom.mockResolvedValue({ state: 'self_join' });
    const selfJoinResponse = await selfJoin.handle(
      req({ path: `/rooms/${ROOM_CODE}/join`, cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(selfJoinResponse?.status).toBe(409);
    expect(await selfJoinResponse?.json()).toEqual({ error: 'ROOM_SELF_JOIN' });

    const full = testFlow();
    full.joinRoom.mockResolvedValue({ state: 'full' });
    const fullResponse = await full.handle(
      req({ path: `/rooms/${ROOM_CODE}/join`, cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(fullResponse?.status).toBe(409);
    expect(await fullResponse?.json()).toEqual({ error: 'ROOM_FULL' });
  });

  it('POST /rooms/:code/joinの成功はguest視点のDTOを返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({ path: `/rooms/${ROOM_CODE}/join`, cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(201);
    expect(await response?.json()).toEqual({
      type: 'room',
      viewerSeat: 'guest',
      room: {
        code: ROOM_CODE,
        state: 'waiting_for_ready',
        hostReady: false,
        guestReady: false,
        matchId: null,
      },
    });
  });

  it('POST /rooms/:code/readyは両者揃うとstarting+matchIdを返し、not_memberは403', async () => {
    const notMember = testFlow();
    notMember.markReady.mockResolvedValue({ state: 'not_member' });
    const notMemberResponse = await notMember.handle(
      req({ path: `/rooms/${ROOM_CODE}/ready`, cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(notMemberResponse?.status).toBe(403);
    expect(await notMemberResponse?.json()).toEqual({ error: 'ROOM_NOT_MEMBER' });

    const flow = testFlow();
    const matchId = 'pvp-11111111-2222-4333-8444-555555555555';
    flow.markReady.mockResolvedValue({
      state: 'updated',
      seat: 'guest',
      room: { state: 'starting', hostReady: true, guestReady: true, matchId },
      seed: 0x1234_5678,
    });
    const response = await flow.handle(
      req({ path: `/rooms/${ROOM_CODE}/ready`, cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({
      type: 'room',
      viewerSeat: 'guest',
      room: { code: ROOM_CODE, state: 'starting', hostReady: true, guestReady: true, matchId },
    });
  });

  it('GET /rooms/:codeはmemberだけ状態を読め、非memberは403', async () => {
    const notMember = testFlow();
    notMember.readRoom.mockResolvedValue({ state: 'not_member' });
    const notMemberResponse = await notMember.handle(
      req({ path: `/rooms/${ROOM_CODE}`, method: 'GET', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(notMemberResponse?.status).toBe(403);

    const flow = testFlow();
    const response = await flow.handle(
      req({ path: `/rooms/${ROOM_CODE}`, method: 'GET', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({
      type: 'room',
      viewerSeat: 'host',
      room: {
        code: ROOM_CODE,
        state: 'waiting_for_guest',
        hostReady: false,
        guestReady: false,
        matchId: null,
      },
    });
  });

  it('POST /rooms/:code/spectator-inviteはhostへtokenを返し、not_host/not_foundを写す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({ path: `/rooms/${ROOM_CODE}/spectator-invite`, cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(200);
    expectPrivateNoStore(response);
    expect(await response?.json()).toEqual({
      type: 'roomSpectatorInvite',
      code: ROOM_CODE,
      spectatorToken: SPECTATOR_TOKEN,
    });
    expect(flow.issueSpectatorInvite).toHaveBeenCalledWith({
      code: ROOM_CODE,
      accountId: ACCOUNT_ID,
      sessionId: SESSION_ID,
      sessionVersion: 3,
    });

    const notHost = testFlow();
    notHost.issueSpectatorInvite.mockResolvedValue({ state: 'not_host' });
    const notHostResponse = await notHost.handle(
      req({ path: `/rooms/${ROOM_CODE}/spectator-invite`, cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(notHostResponse?.status).toBe(403);
    expect(await notHostResponse?.json()).toEqual({ error: 'ROOM_NOT_HOST' });

    const notFound = testFlow();
    notFound.issueSpectatorInvite.mockResolvedValue({ state: 'not_found' });
    const notFoundResponse = await notFound.handle(
      req({ path: `/rooms/${ROOM_CODE}/spectator-invite`, cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(notFoundResponse?.status).toBe(404);
    expect(await notFoundResponse?.json()).toEqual({ error: 'ROOM_NOT_FOUND' });
  });

  it('POST /rooms/:code/spectateはtokenが不正な形なら400、無効/満室/本人参加中をそれぞれ写す', async () => {
    const malformed = testFlow();
    const malformedResponse = await malformed.handle(
      req({
        path: `/rooms/${ROOM_CODE}/spectate`,
        cookie: SESSION_COOKIE,
        body: JSON.stringify({ spectatorToken: 'too-short' }),
      }),
      localBindings(),
    );
    expect(malformedResponse?.status).toBe(400);
    expect(malformed.joinAsSpectator).not.toHaveBeenCalled();

    const extraKey = testFlow();
    const extraKeyResponse = await extraKey.handle(
      req({
        path: `/rooms/${ROOM_CODE}/spectate`,
        cookie: SESSION_COOKIE,
        body: JSON.stringify({ spectatorToken: SPECTATOR_TOKEN, extra: true }),
      }),
      localBindings(),
    );
    expect(extraKeyResponse?.status).toBe(400);

    const invalidToken = testFlow();
    invalidToken.joinAsSpectator.mockResolvedValue({ state: 'invalid_token' });
    const invalidTokenResponse = await invalidToken.handle(
      req({
        path: `/rooms/${ROOM_CODE}/spectate`,
        cookie: SESSION_COOKIE,
        body: JSON.stringify({ spectatorToken: SPECTATOR_TOKEN }),
      }),
      localBindings(),
    );
    expect(invalidTokenResponse?.status).toBe(403);
    expect(await invalidTokenResponse?.json()).toEqual({ error: 'ROOM_SPECTATE_TOKEN_INVALID' });

    const isParticipant = testFlow();
    isParticipant.joinAsSpectator.mockResolvedValue({ state: 'is_participant' });
    const isParticipantResponse = await isParticipant.handle(
      req({
        path: `/rooms/${ROOM_CODE}/spectate`,
        cookie: SESSION_COOKIE,
        body: JSON.stringify({ spectatorToken: SPECTATOR_TOKEN }),
      }),
      localBindings(),
    );
    expect(isParticipantResponse?.status).toBe(409);
    expect(await isParticipantResponse?.json()).toEqual({ error: 'ROOM_SPECTATE_IS_PARTICIPANT' });

    const full = testFlow();
    full.joinAsSpectator.mockResolvedValue({ state: 'full' });
    const fullResponse = await full.handle(
      req({
        path: `/rooms/${ROOM_CODE}/spectate`,
        cookie: SESSION_COOKIE,
        body: JSON.stringify({ spectatorToken: SPECTATOR_TOKEN }),
      }),
      localBindings(),
    );
    expect(fullResponse?.status).toBe(409);
    expect(await fullResponse?.json()).toEqual({ error: 'ROOM_SPECTATE_FULL' });

    const notFound = testFlow();
    notFound.joinAsSpectator.mockResolvedValue({ state: 'not_found' });
    const notFoundResponse = await notFound.handle(
      req({
        path: `/rooms/${ROOM_CODE}/spectate`,
        cookie: SESSION_COOKIE,
        body: JSON.stringify({ spectatorToken: SPECTATOR_TOKEN }),
      }),
      localBindings(),
    );
    expect(notFoundResponse?.status).toBe(404);
  });

  it('POST /rooms/:code/spectateの成功はhostReady/guestReadyを含まないDTOを返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({
        path: `/rooms/${ROOM_CODE}/spectate`,
        cookie: SESSION_COOKIE,
        body: JSON.stringify({ spectatorToken: SPECTATOR_TOKEN }),
      }),
      localBindings(),
    );
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({
      type: 'roomSpectate',
      spectatorCount: 1,
      room: { code: ROOM_CODE, state: 'waiting_for_ready', matchId: null },
    });
    expect(flow.joinAsSpectator).toHaveBeenCalledWith({
      code: ROOM_CODE,
      spectatorToken: SPECTATOR_TOKEN,
      accountId: ACCOUNT_ID,
      sessionId: SESSION_ID,
      sessionVersion: 3,
    });
  });
});
