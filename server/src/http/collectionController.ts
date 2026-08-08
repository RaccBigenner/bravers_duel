/**
 * OLG-202: 初回無償starterの選択/請求。
 *
 * カタログ取得(GET /collection/starters)は誰でも同じ内容なのでsession解決をせず、
 * same-origin Fetch Metadataだけで守る(matchAccessControllerのactive-matchとは違い口座に紐付かない)。
 * 請求(POST /me/starter/claim)はmatchAccessControllerと同じsession cookie解決を経て、
 * OLG-200のissue_card_instance/OLG-202のclaim_free_starterへ委譲する。
 */
import {
  releasedStarters,
  starterContents,
  type StarterDefinition,
} from '../battle/engineBattleAdapter';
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
  OwnershipBpLedgerError,
  SupabaseOwnershipBpLedgerStore,
  type OwnershipBpLedgerStore,
} from '../ledger/ownershipBpLedgerStore';
import { IssueFreeStarterError, issueFreeStarter } from '../ledger/starterIssuance';
import {
  AuthRequestError,
  hasOnlyObjectKeys,
  readAuthJsonObject,
  validateSafeAuthRequest,
  validateUnsafeAuthRequest,
} from './authRequest';

const STARTER_CATALOG_PATH = '/collection/starters';
const STARTER_CLAIM_PATH = '/me/starter/claim';
const STARTER_ID_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

export interface CollectionBindings extends SessionRuntimeBindings {}

export interface CollectionDependencies {
  createStore(credential: SessionStoreCredential, signal: AbortSignal): SessionStore;
  createLedgerStore(
    credential: SessionStoreCredential,
    signal: AbortSignal,
  ): OwnershipBpLedgerStore;
  starterCatalog(): StarterDefinition[];
}

const DEFAULT_DEPENDENCIES = Object.freeze({
  createStore: (credential, signal) =>
    new SupabaseSessionStore(credential, { signal, timeoutMs: 7_000 }),
  createLedgerStore: (credential, signal) =>
    new SupabaseOwnershipBpLedgerStore(credential, { signal, timeoutMs: 10_000 }),
  starterCatalog: () => releasedStarters(),
} satisfies CollectionDependencies);

function responseHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Pragma', 'no-cache');
  headers.set('X-Content-Type-Options', 'nosniff');
  return headers;
}

function collectionJson(body: unknown, status: number, init?: HeadersInit): Response {
  const headers = responseHeaders(init);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), { status, headers });
}

function sessionRequired(profile?: CookieProfile, clear = false): Response {
  const headers = responseHeaders();
  if (profile && clear) {
    headers.append('Set-Cookie', clearOpaqueCookie('session', profile));
  }
  return collectionJson({ error: 'SESSION_REQUIRED' }, 401, headers);
}

function integrityFailure(): Response {
  return collectionJson({ error: 'SESSION_INTEGRITY_FAILURE' }, 503);
}

function unavailable(): Response {
  return collectionJson({ error: 'COLLECTION_UNAVAILABLE' }, 503);
}

async function resolvePrincipal(
  request: Request,
  config: SessionRuntimeConfig,
  profile: CookieProfile,
  dependencies: CollectionDependencies,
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

function starterCatalogBody(catalog: StarterDefinition[]) {
  return {
    type: 'starterCatalog' as const,
    starters: catalog.map((starter) => ({
      starterId: starter.starterId,
      version: starter.version,
      nameKey: starter.nameKey,
      name: starter.name,
      playstyle: starter.playstyle,
      summary: starter.summary,
      contents: starterContents(starter),
    })),
  };
}

function route(pathname: string):
  | { kind: 'catalog'; method: 'GET' }
  | { kind: 'claim'; method: 'POST' }
  | null {
  if (pathname === STARTER_CATALOG_PATH) return { kind: 'catalog', method: 'GET' };
  if (pathname === STARTER_CLAIM_PATH) return { kind: 'claim', method: 'POST' };
  return null;
}

export function createCollectionRequestHandler(
  dependencies: CollectionDependencies = DEFAULT_DEPENDENCIES,
): (request: Request, bindings: CollectionBindings) => Promise<Response | null> {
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
      return collectionJson({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: matched.method });
    }

    try {
      const policy = createSessionRequestPolicy(bindings);

      if (matched.kind === 'catalog') {
        validateSafeAuthRequest(request, policy.appOrigin);
        return collectionJson(starterCatalogBody(dependencies.starterCatalog()), 200);
      }

      validateUnsafeAuthRequest(request, policy.appOrigin);
      const body = await readAuthJsonObject(request);
      if (!hasOnlyObjectKeys(body, ['starterId'])) {
        throw new AuthRequestError('AUTH_BODY_INVALID', 400);
      }
      const starterId = body.starterId;
      if (typeof starterId !== 'string' || !STARTER_ID_PATTERN.test(starterId)) {
        throw new AuthRequestError('AUTH_BODY_INVALID', 400);
      }

      const config = createSessionRuntimeConfig(bindings);
      const profile = resolveCookieProfile(config.appEnvironment, request.url);
      const resolution = await resolvePrincipal(request, config, profile, dependencies);
      if ('response' in resolution) return resolution.response;

      const ledgerStore = dependencies.createLedgerStore(config.storeCredential, request.signal);
      let outcome;
      try {
        outcome = await issueFreeStarter(ledgerStore, {
          accountId: resolution.principal.accountId,
          starterId,
          catalog: dependencies.starterCatalog(),
        });
      } catch (error) {
        if (error instanceof IssueFreeStarterError) {
          if (error.code === 'STARTER_NOT_FOUND') {
            return collectionJson({ error: 'STARTER_NOT_FOUND' }, 404);
          }
          return collectionJson({ error: 'STARTER_NOT_RELEASED' }, 403);
        }
        throw error;
      }

      if (outcome.outcome === 'already_claimed') {
        return collectionJson(
          { error: 'STARTER_ALREADY_CLAIMED', claimedStarterId: outcome.claimedStarterId },
          409,
        );
      }
      return collectionJson(
        { starterId: outcome.starterId, instanceIds: outcome.instanceIds },
        201,
      );
    } catch (error) {
      if (error instanceof AuthRequestError) {
        return collectionJson({ error: error.code }, error.status);
      }
      if (error instanceof SessionRuntimeConfigError) return unavailable();
      if (error instanceof OwnershipBpLedgerError) return unavailable();
      return unavailable();
    }
  };
}

export const handleCollectionRequest = createCollectionRequestHandler();
