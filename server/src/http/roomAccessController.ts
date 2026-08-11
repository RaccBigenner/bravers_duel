import {
  parseRoomResponse,
  parseRoomSpectateResponse,
  parseRoomSpectatorInviteResponse,
  parseSpectatorToken,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  ROOM_CODE_PATTERN,
} from '@bravers/protocol';
import {
  clearOpaqueCookie,
  parseOpaqueCookie,
  resolveCookieProfile,
  type CookieProfile,
} from '../auth/sessionCookies';
import { lookupOpaqueSessionToken } from '../auth/sessionAuthentication';
import {
  createSessionRequestPolicy,
  createSessionRuntimeConfig,
  SessionRuntimeConfigError,
  type SessionRuntimeBindings,
  type SessionRuntimeConfig,
} from '../auth/sessionRuntimeConfig';
import {
  SupabaseSessionStore,
  type SessionPrincipal,
  type SessionStore,
  type SessionStoreCredential,
} from '../auth/supabaseSessionStore';
import {
  roomCoordinatorStub,
  type RoomActionInput,
  type RoomCoordinatorBindings,
  type RoomCoordinatorPort,
  type RoomCreateResult,
  type RoomJoinResult,
  type RoomReadResult,
  type RoomReadyResult,
  type RoomSpectateJoinResult,
  type RoomSpectatorInviteResult,
} from '../room/roomCoordinatorDurableObject';
import {
  AuthRequestError,
  hasOnlyObjectKeys,
  readAuthJsonObject,
  validateSafeAuthRequest,
  validateUnsafeAuthRequest,
} from './authRequest';

/**
 * OLG-300: 招待ルーム（G3 PvP）のHTTP入口。`matchAccessController.ts`と同じ形
 * （dependency injection・exact validators・fail-closed）に揃える。
 *
 * 既知のscope境界: hostが自分のroom codeを忘れて（reloadでURLも失って）再度
 * `POST /rooms`を呼ぶと、SessionCoordinatorDOのreserveNpcMatchと違いroomはsession単位で
 * 追跡していないため、新しい別のroomが作られる。host自身のreload復帰はroom code/招待URLの
 * client側保持（Step G）で担保し、サーバー側のreconnect対応はOLG-303で扱う。
 */

const ROOMS_PATH = '/rooms';
const ROOM_JOIN_PATH = /^\/rooms\/([A-Za-z0-9]{1,8})\/join$/;
const ROOM_READY_PATH = /^\/rooms\/([A-Za-z0-9]{1,8})\/ready$/;
const ROOM_STATE_PATH = /^\/rooms\/([A-Za-z0-9]{1,8})$/;
const ROOM_SPECTATOR_INVITE_PATH = /^\/rooms\/([A-Za-z0-9]{1,8})\/spectator-invite$/;
const ROOM_SPECTATE_PATH = /^\/rooms\/([A-Za-z0-9]{1,8})\/spectate$/;

/** codeが衝突し続けた場合に諦めるまでの試行回数。31^6の空間で現実的な衝突率は極小。 */
const MAX_ROOM_CODE_ATTEMPTS = 5;

export interface RoomAccessBindings extends SessionRuntimeBindings, RoomCoordinatorBindings {}

export interface RoomAccessDependencies {
  createStore(credential: SessionStoreCredential, signal: AbortSignal): SessionStore;
  roomStub(bindings: RoomAccessBindings, code: string): RoomCoordinatorPort;
  randomRoomCode(): string;
}

function randomRoomCode(): string {
  let code = '';
  for (let index = 0; index < ROOM_CODE_LENGTH; index += 1) {
    const value = crypto.getRandomValues(new Uint32Array(1))[0]!;
    code += ROOM_CODE_ALPHABET[value % ROOM_CODE_ALPHABET.length];
  }
  return code;
}

const DEFAULT_DEPENDENCIES = Object.freeze({
  createStore: (credential, signal) =>
    new SupabaseSessionStore(credential, { signal, timeoutMs: 7_000 }),
  roomStub: (bindings, code) => roomCoordinatorStub(bindings, code),
  randomRoomCode,
} satisfies RoomAccessDependencies);

function responseHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Pragma', 'no-cache');
  headers.set('X-Content-Type-Options', 'nosniff');
  return headers;
}

function roomJson(body: unknown, status: number, init?: HeadersInit): Response {
  const headers = responseHeaders(init);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), { status, headers });
}

function sessionRequired(profile?: CookieProfile, clear = false): Response {
  const headers = responseHeaders();
  if (profile && clear) {
    headers.append('Set-Cookie', clearOpaqueCookie('session', profile));
  }
  return roomJson({ error: 'SESSION_REQUIRED' }, 401, headers);
}

function integrityFailure(): Response {
  return roomJson({ error: 'SESSION_INTEGRITY_FAILURE' }, 503);
}

function unavailable(): Response {
  return roomJson({ error: 'ROOM_ACCESS_UNAVAILABLE' }, 503);
}

function roomNotFound(): Response {
  return roomJson({ error: 'ROOM_NOT_FOUND' }, 404);
}

function roomNotMember(): Response {
  return roomJson({ error: 'ROOM_NOT_MEMBER' }, 403);
}

function roomNotHost(): Response {
  return roomJson({ error: 'ROOM_NOT_HOST' }, 403);
}

function roomSpectateTokenInvalid(): Response {
  return roomJson({ error: 'ROOM_SPECTATE_TOKEN_INVALID' }, 403);
}

function roomSpectateIsParticipant(): Response {
  return roomJson({ error: 'ROOM_SPECTATE_IS_PARTICIPANT' }, 409);
}

function roomSpectateFull(): Response {
  return roomJson({ error: 'ROOM_SPECTATE_FULL' }, 409);
}

async function resolvePrincipal(
  request: Request,
  config: SessionRuntimeConfig,
  profile: CookieProfile,
  dependencies: RoomAccessDependencies,
): Promise<{ principal: SessionPrincipal } | { response: Response }> {
  const cookie = parseOpaqueCookie(request.headers.get('Cookie'), 'session', profile);
  if (cookie.state !== 'valid') {
    return { response: sessionRequired(profile, cookie.state === 'invalid') };
  }
  const store = dependencies.createStore(config.storeCredential, request.signal);
  const lookup = await lookupOpaqueSessionToken(cookie.token, store, config.cryptoKeys);
  if (lookup.state === 'ready') return { principal: lookup.principal };
  if (lookup.state === 'ambiguous' || lookup.state === 'integrity_failure') {
    return { response: integrityFailure() };
  }
  return { response: sessionRequired(profile, true) };
}

function actionInput(code: string, principal: SessionPrincipal): RoomActionInput {
  return {
    code,
    accountId: principal.accountId,
    sessionId: principal.sessionId,
    sessionVersion: principal.sessionVersion,
  };
}

function roomBody(
  code: string,
  viewerSeat: 'host' | 'guest',
  room: { state: string; hostReady: boolean; guestReady: boolean; matchId: string | null },
): Record<string, unknown> {
  return { type: 'room', viewerSeat, room: { code, ...room } };
}

function spectatorInviteBody(code: string, spectatorToken: string): Record<string, unknown> {
  return { type: 'roomSpectatorInvite', code, spectatorToken };
}

function spectateBody(
  code: string,
  spectatorCount: number,
  room: { state: string; matchId: string | null },
): Record<string, unknown> {
  return { type: 'roomSpectate', spectatorCount, room: { code, ...room } };
}

function route(pathname: string):
  | { kind: 'create'; method: 'POST' }
  | { kind: 'join'; code: string; method: 'POST' }
  | { kind: 'ready'; code: string; method: 'POST' }
  | { kind: 'state'; code: string; method: 'GET' }
  | { kind: 'spectatorInvite'; code: string; method: 'POST' }
  | { kind: 'spectate'; code: string; method: 'POST' }
  | null {
  if (pathname === ROOMS_PATH) return { kind: 'create', method: 'POST' };
  const spectatorInvite = pathname.match(ROOM_SPECTATOR_INVITE_PATH)?.[1];
  if (spectatorInvite && ROOM_CODE_PATTERN.test(spectatorInvite)) {
    return { kind: 'spectatorInvite', code: spectatorInvite, method: 'POST' };
  }
  const spectate = pathname.match(ROOM_SPECTATE_PATH)?.[1];
  if (spectate && ROOM_CODE_PATTERN.test(spectate)) {
    return { kind: 'spectate', code: spectate, method: 'POST' };
  }
  const join = pathname.match(ROOM_JOIN_PATH)?.[1];
  if (join && ROOM_CODE_PATTERN.test(join)) return { kind: 'join', code: join, method: 'POST' };
  const ready = pathname.match(ROOM_READY_PATH)?.[1];
  if (ready && ROOM_CODE_PATTERN.test(ready)) return { kind: 'ready', code: ready, method: 'POST' };
  const state = pathname.match(ROOM_STATE_PATH)?.[1];
  if (state && ROOM_CODE_PATTERN.test(state)) return { kind: 'state', code: state, method: 'GET' };
  return null;
}

async function handleCreate(
  bindings: RoomAccessBindings,
  principal: SessionPrincipal,
  dependencies: RoomAccessDependencies,
): Promise<Response> {
  for (let attempt = 0; attempt < MAX_ROOM_CODE_ATTEMPTS; attempt += 1) {
    const code = dependencies.randomRoomCode();
    const stub = dependencies.roomStub(bindings, code);
    const result: RoomCreateResult = await stub.createRoom(actionInput(code, principal));
    if (result.state === 'collision') continue;
    const body = roomBody(code, 'host', result.room);
    const parsed = parseRoomResponse(body);
    if (!parsed) return unavailable();
    return roomJson(parsed, result.created ? 201 : 200);
  }
  return roomJson({ error: 'ROOM_CODE_EXHAUSTED' }, 503);
}

async function handleJoin(
  bindings: RoomAccessBindings,
  code: string,
  principal: SessionPrincipal,
  dependencies: RoomAccessDependencies,
): Promise<Response> {
  const stub = dependencies.roomStub(bindings, code);
  const result: RoomJoinResult = await stub.joinRoom(actionInput(code, principal));
  if (result.state === 'not_found') return roomNotFound();
  if (result.state === 'self_join') return roomJson({ error: 'ROOM_SELF_JOIN' }, 409);
  if (result.state === 'full') return roomJson({ error: 'ROOM_FULL' }, 409);
  const body = roomBody(code, 'guest', result.room);
  const parsed = parseRoomResponse(body);
  if (!parsed) return unavailable();
  return roomJson(parsed, result.created ? 201 : 200);
}

async function handleReady(
  bindings: RoomAccessBindings,
  code: string,
  principal: SessionPrincipal,
  dependencies: RoomAccessDependencies,
): Promise<Response> {
  const stub = dependencies.roomStub(bindings, code);
  const result: RoomReadyResult = await stub.markReady(actionInput(code, principal));
  if (result.state === 'not_found') return roomNotFound();
  if (result.state === 'not_member') return roomNotMember();
  const body = roomBody(code, result.seat, result.room);
  const parsed = parseRoomResponse(body);
  return parsed ? roomJson(parsed, 200) : unavailable();
}

async function handleState(
  bindings: RoomAccessBindings,
  code: string,
  principal: SessionPrincipal,
  dependencies: RoomAccessDependencies,
): Promise<Response> {
  const stub = dependencies.roomStub(bindings, code);
  const result: RoomReadResult = await stub.readRoom(actionInput(code, principal));
  if (result.state === 'not_found') return roomNotFound();
  if (result.state === 'not_member') return roomNotMember();
  const body = roomBody(code, result.seat, result.room);
  const parsed = parseRoomResponse(body);
  return parsed ? roomJson(parsed, 200) : unavailable();
}

/** OLG-305: hostだけが観戦用招待token（room codeとは別値）を発行できる。 */
async function handleSpectatorInvite(
  bindings: RoomAccessBindings,
  code: string,
  principal: SessionPrincipal,
  dependencies: RoomAccessDependencies,
): Promise<Response> {
  const stub = dependencies.roomStub(bindings, code);
  const result: RoomSpectatorInviteResult = await stub.issueSpectatorInvite(
    actionInput(code, principal),
  );
  if (result.state === 'not_found') return roomNotFound();
  if (result.state === 'not_host') return roomNotHost();
  const body = spectatorInviteBody(code, result.spectatorToken);
  const parsed = parseRoomSpectatorInviteResponse(body);
  return parsed ? roomJson(parsed, 200) : unavailable();
}

/** OLG-305: 招待tokenを持つ人だけがread-onlyで観戦参加できる。 */
async function handleSpectate(
  bindings: RoomAccessBindings,
  code: string,
  spectatorToken: string,
  principal: SessionPrincipal,
  dependencies: RoomAccessDependencies,
): Promise<Response> {
  const stub = dependencies.roomStub(bindings, code);
  const result: RoomSpectateJoinResult = await stub.joinAsSpectator({
    code,
    spectatorToken,
    accountId: principal.accountId,
    sessionId: principal.sessionId,
    sessionVersion: principal.sessionVersion,
  });
  if (result.state === 'not_found') return roomNotFound();
  if (result.state === 'invalid_token') return roomSpectateTokenInvalid();
  if (result.state === 'is_participant') return roomSpectateIsParticipant();
  if (result.state === 'full') return roomSpectateFull();
  const body = spectateBody(code, result.spectatorCount, result.room);
  const parsed = parseRoomSpectateResponse(body);
  return parsed ? roomJson(parsed, 200) : unavailable();
}

export function createRoomAccessRequestHandler(
  dependencies: RoomAccessDependencies = DEFAULT_DEPENDENCIES,
): (request: Request, bindings: RoomAccessBindings) => Promise<Response | null> {
  return async (request, bindings) => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return null;
    }
    const matched = route(url.pathname);
    if (!matched) return null;
    if (request.method !== matched.method) {
      return roomJson({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: matched.method });
    }

    try {
      const policy = createSessionRequestPolicy(bindings);
      let spectatorToken: string | null = null;
      if (matched.method === 'POST') {
        validateUnsafeAuthRequest(request, policy.appOrigin);
        const body = await readAuthJsonObject(request);
        const allowedBodyKeys = matched.kind === 'spectate' ? (['spectatorToken'] as const) : ([] as const);
        if (!hasOnlyObjectKeys(body, allowedBodyKeys)) {
          throw new AuthRequestError('AUTH_BODY_INVALID', 400);
        }
        if (matched.kind === 'spectate') {
          spectatorToken = parseSpectatorToken(body.spectatorToken);
          if (!spectatorToken) throw new AuthRequestError('AUTH_BODY_INVALID', 400);
        }
      } else {
        validateSafeAuthRequest(request, policy.appOrigin);
      }

      const config = createSessionRuntimeConfig(bindings);
      const profile = resolveCookieProfile(config.appEnvironment, request.url);
      const resolution = await resolvePrincipal(request, config, profile, dependencies);
      if ('response' in resolution) return resolution.response;
      const principal = resolution.principal;

      if (matched.kind === 'create') return handleCreate(bindings, principal, dependencies);
      if (matched.kind === 'join') return handleJoin(bindings, matched.code, principal, dependencies);
      if (matched.kind === 'ready') return handleReady(bindings, matched.code, principal, dependencies);
      if (matched.kind === 'spectatorInvite') {
        return handleSpectatorInvite(bindings, matched.code, principal, dependencies);
      }
      if (matched.kind === 'spectate') {
        return handleSpectate(bindings, matched.code, spectatorToken!, principal, dependencies);
      }
      return handleState(bindings, matched.code, principal, dependencies);
    } catch (error) {
      if (error instanceof AuthRequestError) {
        return roomJson({ error: error.code }, error.status);
      }
      if (error instanceof SessionRuntimeConfigError) return unavailable();
      return unavailable();
    }
  };
}

export const handleRoomAccessRequest = createRoomAccessRequestHandler();
