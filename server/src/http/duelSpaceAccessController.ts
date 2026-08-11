import { parseDuelSpaceResponse } from '@bravers/protocol';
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
  duelSpaceCoordinatorStub,
  type DuelSpaceBindings,
  type DuelSpaceCoordinatorPort,
} from '../duelspace/duelSpaceDurableObject';
import {
  AuthRequestError,
  hasOnlyObjectKeys,
  readAuthJsonObject,
  validateUnsafeAuthRequest,
} from './authRequest';

/**
 * OLG-400: デュエルスペースのHTTP入口。`roomAccessController.ts`と同じ形
 * （dependency injection・exact validators・fail-closed）に揃える。
 *
 * どちらのpathもPOST限定（presence更新は副作用を持つため、CSRF対策のunsafe request検証を
 * 通す必要がある。GETによる状態取得は今回の増分では持たず、enterの戻り値がそのまま
 * client側の最新一覧になる）。
 */

const ENTER_PATH = '/duelspace/enter';
const LEAVE_PATH = '/duelspace/leave';

export interface DuelSpaceAccessBindings extends SessionRuntimeBindings, DuelSpaceBindings {}

export interface DuelSpaceAccessDependencies {
  createStore(credential: SessionStoreCredential, signal: AbortSignal): SessionStore;
  duelSpaceStub(bindings: DuelSpaceAccessBindings): DuelSpaceCoordinatorPort;
}

const DEFAULT_DEPENDENCIES = Object.freeze({
  createStore: (credential, signal) =>
    new SupabaseSessionStore(credential, { signal, timeoutMs: 7_000 }),
  duelSpaceStub: (bindings) => duelSpaceCoordinatorStub(bindings),
} satisfies DuelSpaceAccessDependencies);

function responseHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Pragma', 'no-cache');
  headers.set('X-Content-Type-Options', 'nosniff');
  return headers;
}

function duelSpaceJson(body: unknown, status: number, init?: HeadersInit): Response {
  const headers = responseHeaders(init);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), { status, headers });
}

function sessionRequired(profile?: CookieProfile, clear = false): Response {
  const headers = responseHeaders();
  if (profile && clear) {
    headers.append('Set-Cookie', clearOpaqueCookie('session', profile));
  }
  return duelSpaceJson({ error: 'SESSION_REQUIRED' }, 401, headers);
}

function integrityFailure(): Response {
  return duelSpaceJson({ error: 'SESSION_INTEGRITY_FAILURE' }, 503);
}

function unavailable(): Response {
  return duelSpaceJson({ error: 'DUEL_SPACE_ACCESS_UNAVAILABLE' }, 503);
}

async function resolvePrincipal(
  request: Request,
  config: SessionRuntimeConfig,
  profile: CookieProfile,
  dependencies: DuelSpaceAccessDependencies,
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

function route(pathname: string): { kind: 'enter' | 'leave' } | null {
  if (pathname === ENTER_PATH) return { kind: 'enter' };
  if (pathname === LEAVE_PATH) return { kind: 'leave' };
  return null;
}

export function createDuelSpaceAccessRequestHandler(
  dependencies: DuelSpaceAccessDependencies = DEFAULT_DEPENDENCIES,
): (request: Request, bindings: DuelSpaceAccessBindings) => Promise<Response | null> {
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
      return duelSpaceJson({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'POST' });
    }

    try {
      const policy = createSessionRequestPolicy(bindings);
      validateUnsafeAuthRequest(request, policy.appOrigin);
      const body = await readAuthJsonObject(request);
      if (!hasOnlyObjectKeys(body, [])) {
        throw new AuthRequestError('AUTH_BODY_INVALID', 400);
      }

      const config = createSessionRuntimeConfig(bindings);
      const profile = resolveCookieProfile(config.appEnvironment, request.url);
      const resolution = await resolvePrincipal(request, config, profile, dependencies);
      if ('response' in resolution) return resolution.response;
      const principal = resolution.principal;
      const stub = dependencies.duelSpaceStub(bindings);

      if (matched.kind === 'leave') {
        await stub.leave({ accountId: principal.accountId });
        return new Response(null, { status: 204, headers: responseHeaders() });
      }

      const result = await stub.enter({ accountId: principal.accountId });
      const parsed = parseDuelSpaceResponse(result);
      return parsed ? duelSpaceJson(parsed, 200) : unavailable();
    } catch (error) {
      if (error instanceof AuthRequestError) {
        return duelSpaceJson({ error: error.code }, error.status);
      }
      if (error instanceof SessionRuntimeConfigError) return unavailable();
      return unavailable();
    }
  };
}

export const handleDuelSpaceAccessRequest = createDuelSpaceAccessRequestHandler();
