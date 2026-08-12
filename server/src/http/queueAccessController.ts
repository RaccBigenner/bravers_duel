import { parseQueueResponse, parseQueueStatusResponse } from '@bravers/protocol';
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
  queueCoordinatorStub,
  type QueueActionInput,
  type QueueBindings,
  type QueueCoordinatorPort,
  type QueueJoinActionInput,
  type QueueJoinResult,
  type QueueStatusResult,
} from '../queue/queueDurableObject';
import type { DeckList } from '../battle/engineBattleAdapter';
import {
  AuthRequestError,
  hasOnlyObjectKeys,
  readAuthJsonObject,
  validateUnsafeAuthRequest,
} from './authRequest';

/**
 * OLG-402/OLG-403: クイック対戦の待ち行列のHTTP入口。`roomAccessController.ts`/
 * `duelSpaceAccessController.ts`と同じ形（dependency injection・exact validators・
 * fail-closed）に揃える。全pathともPOST限定（join/cancelは副作用を持つためCSRF対策検証を
 * 通す必要があり、statusは読み取り専用だが同じ検証経路に揃えるためPOSTに統一する）。
 *
 * OLG-402残り: `join`はclientから自seat分のdeckも受け取る。QueueDO.joinが`battleStart`材料
 * (相手が見つかった回だけでなく以後の冪等な再送でも)を返した時は、それをそのまま
 * `MatchDO.startPvpBattle`へ渡す（`roomAccessController.ts`の`handleReady`と同じ橋渡しの形。
 * クイック対戦は必ずrated: true。RoomのmarkReadyと違いqueueは相手探索と対戦開始が同じ`join`
 * 呼び出しで起きるため、待ち→matched遷移も既にmatchedな再送(heartbeat)もこの1entrypointで扱う）。
 */

const JOIN_PATH = '/queue/join';
const CANCEL_PATH = '/queue/cancel';
const STATUS_PATH = '/queue/status';

/**
 * OLG-402残り: `roomAccessController.ts`のMatchStub/MatchNamespaceと同じ最小dependency
 * injectionの形に揃える（このコントローラはMatchDOの他メソッドを一切使わないため、
 * この1メソッドだけ持つ）。
 */
interface MatchStub {
  startPvpBattle(input: {
    player1: { accountId: string; sessionId: string; sessionVersion: number };
    player2: { accountId: string; sessionId: string; sessionVersion: number };
    seed: number;
    decks: [DeckList, DeckList];
    rated: boolean;
  }): Promise<{ state: 'ready'; created: boolean } | { state: 'conflict' } | { state: 'unavailable' }>;
}

interface MatchNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): MatchStub;
}

export interface QueueAccessBindings extends SessionRuntimeBindings, QueueBindings {
  MATCH_DO?: MatchNamespace;
}

export interface QueueAccessDependencies {
  createStore(credential: SessionStoreCredential, signal: AbortSignal): SessionStore;
  queueStub(bindings: QueueAccessBindings): QueueCoordinatorPort;
  matchStub(bindings: QueueAccessBindings, matchId: string): MatchStub;
}

const DEFAULT_DEPENDENCIES = Object.freeze({
  createStore: (credential, signal) =>
    new SupabaseSessionStore(credential, { signal, timeoutMs: 7_000 }),
  queueStub: (bindings) => queueCoordinatorStub(bindings),
  matchStub: (bindings, matchId) => {
    if (!bindings.MATCH_DO) throw new Error('MATCH_NAMESPACE_UNAVAILABLE');
    return bindings.MATCH_DO.get(bindings.MATCH_DO.idFromName(matchId));
  },
} satisfies QueueAccessDependencies);

function responseHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Pragma', 'no-cache');
  headers.set('X-Content-Type-Options', 'nosniff');
  return headers;
}

function queueJson(body: unknown, status: number, init?: HeadersInit): Response {
  const headers = responseHeaders(init);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), { status, headers });
}

function sessionRequired(profile?: CookieProfile, clear = false): Response {
  const headers = responseHeaders();
  if (profile && clear) {
    headers.append('Set-Cookie', clearOpaqueCookie('session', profile));
  }
  return queueJson({ error: 'SESSION_REQUIRED' }, 401, headers);
}

function integrityFailure(): Response {
  return queueJson({ error: 'SESSION_INTEGRITY_FAILURE' }, 503);
}

function unavailable(): Response {
  return queueJson({ error: 'QUEUE_ACCESS_UNAVAILABLE' }, 503);
}

/** OLG-402残り: queue自体は組み終わっているがMatchDO呼び出しが失敗した場合。再送で自然回復する。 */
function matchStartUnavailable(): Response {
  return queueJson({ error: 'QUEUE_MATCH_START_UNAVAILABLE' }, 503);
}

/** HTTP境界での軽い構造検査だけ。合法性判定はEngineBattleAdapter.createPvp(MatchDO側)へ委ねる。 */
function isDeckListBody(value: unknown): value is DeckList {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    Object.keys(candidate).length === 2 &&
    Array.isArray(candidate.characterIds) &&
    candidate.characterIds.every((id) => typeof id === 'string') &&
    Array.isArray(candidate.cardIds) &&
    candidate.cardIds.every((id) => typeof id === 'string')
  );
}

async function resolvePrincipal(
  request: Request,
  config: SessionRuntimeConfig,
  profile: CookieProfile,
  dependencies: QueueAccessDependencies,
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

function actionInput(principal: SessionPrincipal): QueueActionInput {
  return {
    accountId: principal.accountId,
    sessionId: principal.sessionId,
    sessionVersion: principal.sessionVersion,
  };
}

function joinActionInput(principal: SessionPrincipal, deck: DeckList): QueueJoinActionInput {
  return { ...actionInput(principal), deck };
}

function joinResultBody(result: QueueJoinResult): Record<string, unknown> {
  if (result.state === 'matched') {
    return { type: 'queue', state: 'matched', matchId: result.matchId, seat: result.seat };
  }
  return { type: 'queue', state: 'waiting', matchId: null, seat: null };
}

function statusResultBody(result: QueueStatusResult): Record<string, unknown> {
  return { type: 'queueStatus', presence: result.presence };
}

function route(pathname: string): { kind: 'join' | 'cancel' | 'status' } | null {
  if (pathname === JOIN_PATH) return { kind: 'join' };
  if (pathname === CANCEL_PATH) return { kind: 'cancel' };
  if (pathname === STATUS_PATH) return { kind: 'status' };
  return null;
}

export function createQueueAccessRequestHandler(
  dependencies: QueueAccessDependencies = DEFAULT_DEPENDENCIES,
): (request: Request, bindings: QueueAccessBindings) => Promise<Response | null> {
  return async (request, bindings) => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return null;
    }
    const matched = route(url.pathname);
    if (!matched) return null;
    if (request.method !== 'POST') {
      return queueJson({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'POST' });
    }

    try {
      const policy = createSessionRequestPolicy(bindings);
      validateUnsafeAuthRequest(request, policy.appOrigin);
      const body = await readAuthJsonObject(request);
      const allowedBodyKeys = matched.kind === 'join' ? (['deck'] as const) : ([] as const);
      if (!hasOnlyObjectKeys(body, allowedBodyKeys)) {
        throw new AuthRequestError('AUTH_BODY_INVALID', 400);
      }
      let deck: DeckList | null = null;
      if (matched.kind === 'join') {
        if (!isDeckListBody(body.deck)) throw new AuthRequestError('AUTH_BODY_INVALID', 400);
        deck = body.deck;
      }

      const config = createSessionRuntimeConfig(bindings);
      const profile = resolveCookieProfile(config.appEnvironment, request.url);
      const resolution = await resolvePrincipal(request, config, profile, dependencies);
      if ('response' in resolution) return resolution.response;
      const principal = resolution.principal;
      const stub = dependencies.queueStub(bindings);

      if (matched.kind === 'cancel') {
        await stub.cancel(actionInput(principal));
        return new Response(null, { status: 204, headers: responseHeaders() });
      }

      if (matched.kind === 'status') {
        const result = await stub.status(actionInput(principal));
        const parsed = parseQueueStatusResponse(statusResultBody(result));
        return parsed ? queueJson(parsed, 200) : unavailable();
      }

      const result = await stub.join(joinActionInput(principal, deck!));
      // OLG-402残り: 相手が見つかっている(matched)回は、応答を組む前に必ず
      // `MatchDO.startPvpBattle`を呼ぶ（新規に組まれた回・既に組まれた相手の再送/heartbeat
      // どちらでも冪等に呼べるため、片方の失敗はもう片方の再送が自然に回復させる）。
      if (result.state === 'matched') {
        const started = await dependencies.matchStub(bindings, result.matchId).startPvpBattle({
          player1: result.battleStart.player1,
          player2: result.battleStart.player2,
          seed: result.battleStart.seed,
          decks: [result.battleStart.decks.player1, result.battleStart.decks.player2],
          rated: true,
        });
        if (started.state !== 'ready') return matchStartUnavailable();
      }
      const parsed = parseQueueResponse(joinResultBody(result));
      return parsed ? queueJson(parsed, 200) : unavailable();
    } catch (error) {
      if (error instanceof AuthRequestError) {
        return queueJson({ error: error.code }, error.status);
      }
      if (error instanceof SessionRuntimeConfigError) return unavailable();
      return unavailable();
    }
  };
}

export const handleQueueAccessRequest = createQueueAccessRequestHandler();
