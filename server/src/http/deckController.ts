/**
 * OLG-207: 所持カード一覧・保存デッキのHTTPルート。
 *
 * collectionController.ts/shopController.tsと同じ形のsession解決・same-origin検査・
 * エラーレスポンスを使う。書込み系はshopControllerと同じくPOST固定パスにし
 * (PUT/DELETEは使わない。validateUnsafeAuthRequestがPOST以外を拒否するため)、
 * 対象デッキはbody内のdeckIdで指定する。
 */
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
  createDeckDraft,
  deleteDeckDraft,
  DeckManagementError,
  listOwnedCards,
  listSavedDecks,
  updateDeckDraft,
} from '../ledger/deckManagement';
import { DeckStoreError, SupabaseDeckStore, type DeckStore } from '../ledger/deckStore';
import {
  AuthRequestError,
  hasOnlyObjectKeys,
  readAuthJsonObject,
  validateSafeAuthRequest,
  validateUnsafeAuthRequest,
} from './authRequest';

const OWNED_CARDS_PATH = '/me/cards';
const DECKS_PATH = '/me/decks';
const DECKS_UPDATE_PATH = '/me/decks/update';
const DECKS_DELETE_PATH = '/me/decks/delete';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PRINTING_ID_PATTERN = /^[1-9][0-9]*-[A-Z][0-9]{3}-[A-Z]{1,3}$/;
const MAX_DECK_NAME_LENGTH = 40;
const MAX_CHARACTER_SLOTS = 3;
const MAX_DECK_CARDS = 60;
const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';
const IDEMPOTENCY_KEY_HEADER_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export interface DeckBindings extends SessionRuntimeBindings {}

export interface DeckDependencies {
  createStore(credential: SessionStoreCredential, signal: AbortSignal): SessionStore;
  createDeckStore(credential: SessionStoreCredential, signal: AbortSignal): DeckStore;
}

const DEFAULT_DEPENDENCIES = Object.freeze({
  createStore: (credential, signal) =>
    new SupabaseSessionStore(credential, { signal, timeoutMs: 7_000 }),
  createDeckStore: (credential, signal) => new SupabaseDeckStore(credential, { signal, timeoutMs: 10_000 }),
} satisfies DeckDependencies);

function responseHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Pragma', 'no-cache');
  headers.set('X-Content-Type-Options', 'nosniff');
  return headers;
}

function deckJson(body: unknown, status: number, init?: HeadersInit): Response {
  const headers = responseHeaders(init);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), { status, headers });
}

function sessionRequired(profile?: CookieProfile, clear = false): Response {
  const headers = responseHeaders();
  if (profile && clear) {
    headers.append('Set-Cookie', clearOpaqueCookie('session', profile));
  }
  return deckJson({ error: 'SESSION_REQUIRED' }, 401, headers);
}

function integrityFailure(): Response {
  return deckJson({ error: 'SESSION_INTEGRITY_FAILURE' }, 503);
}

function unavailable(): Response {
  return deckJson({ error: 'DECK_UNAVAILABLE' }, 503);
}

async function resolvePrincipal(
  request: Request,
  config: SessionRuntimeConfig,
  profile: CookieProfile,
  dependencies: DeckDependencies,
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

function readIdempotencyKey(request: Request): string {
  const value = request.headers.get(IDEMPOTENCY_KEY_HEADER);
  if (value === null || !IDEMPOTENCY_KEY_HEADER_PATTERN.test(value)) {
    throw new AuthRequestError('AUTH_BODY_INVALID', 400);
  }
  return value;
}

function readDeckName(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_DECK_NAME_LENGTH) {
    throw new AuthRequestError('AUTH_BODY_INVALID', 400);
  }
  return value;
}

function readPrintingIdArray(value: unknown, max: number): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > max) {
    throw new AuthRequestError('AUTH_BODY_INVALID', 400);
  }
  return value.map((entry) => {
    if (typeof entry !== 'string' || !PRINTING_ID_PATTERN.test(entry)) {
      throw new AuthRequestError('AUTH_BODY_INVALID', 400);
    }
    return entry;
  });
}

function readDeckId(value: unknown): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new AuthRequestError('AUTH_BODY_INVALID', 400);
  }
  return value;
}

function readExpectedVersion(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new AuthRequestError('AUTH_BODY_INVALID', 400);
  }
  return Number(value);
}

function ownedCardsBody(cards: { printingId: string; count: number }[]) {
  return {
    type: 'ownedCards' as const,
    cards: cards.map((c) => ({ printingId: c.printingId, count: c.count })),
  };
}

function savedDecksBody(
  decks: {
    deckId: string;
    name: string;
    characterPrintingIds: string[];
    cardPrintingIds: string[];
    formatId: string;
    formatVersion: number;
    version: number;
    updatedAt: string;
  }[],
) {
  return {
    type: 'savedDecks' as const,
    decks: decks.map((deck) => ({
      deckId: deck.deckId,
      name: deck.name,
      characterPrintingIds: deck.characterPrintingIds,
      cardPrintingIds: deck.cardPrintingIds,
      formatId: deck.formatId,
      formatVersion: deck.formatVersion,
      version: deck.version,
      updatedAt: deck.updatedAt,
    })),
  };
}

function deckManagementErrorResponse(error: DeckManagementError): Response {
  if (error.code === 'DECK_ILLEGAL') {
    return deckJson({ error: 'DECK_ILLEGAL', legality: error.detail }, 422);
  }
  return deckJson({ error: 'DECK_CARDS_NOT_OWNED', shortfalls: error.detail }, 409);
}

function route(
  pathname: string,
):
  | { kind: 'owned-cards'; method: 'GET' }
  | { kind: 'decks-list'; method: 'GET' }
  | { kind: 'decks-create'; method: 'POST' }
  | { kind: 'decks-update'; method: 'POST' }
  | { kind: 'decks-delete'; method: 'POST' }
  | null {
  if (pathname === OWNED_CARDS_PATH) return { kind: 'owned-cards', method: 'GET' };
  if (pathname === DECKS_UPDATE_PATH) return { kind: 'decks-update', method: 'POST' };
  if (pathname === DECKS_DELETE_PATH) return { kind: 'decks-delete', method: 'POST' };
  // DECKS_PATHはGET(一覧)/POST(新規作成)の両方を受けるので、メソッドで分岐する
  // 呼出側(createDeckRequestHandler)に判定を任せ、ここでは何も返さない。
  return null;
}

export function createDeckRequestHandler(
  dependencies: DeckDependencies = DEFAULT_DEPENDENCIES,
): (request: Request, bindings: DeckBindings) => Promise<Response | null> {
  return async (request, bindings) => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return null;
    }

    let matched = route(url.pathname);
    if (!matched && url.pathname === DECKS_PATH) {
      if (request.method === 'GET') matched = { kind: 'decks-list', method: 'GET' };
      else if (request.method === 'POST') matched = { kind: 'decks-create', method: 'POST' };
      else return deckJson({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'GET, POST' });
    }
    // pathnameがこのcontrollerの担当外ならnullを返し、呼出側(index.ts)を次のcontrollerへ進める。
    if (!matched) return null;
    if (request.method !== matched.method) {
      return deckJson({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: matched.method });
    }

    try {
      const policy = createSessionRequestPolicy(bindings);
      const isSafe = matched.kind === 'owned-cards' || matched.kind === 'decks-list';
      if (isSafe) validateSafeAuthRequest(request, policy.appOrigin);
      else validateUnsafeAuthRequest(request, policy.appOrigin);

      let idempotencyKey: string | undefined;
      let name: string | undefined;
      let characterPrintingIds: string[] | undefined;
      let cardPrintingIds: string[] | undefined;
      let deckId: string | undefined;
      let expectedVersion: number | undefined;

      if (matched.kind === 'decks-create') {
        idempotencyKey = readIdempotencyKey(request);
        const body = await readAuthJsonObject(request);
        if (!hasOnlyObjectKeys(body, ['name', 'characterPrintingIds', 'cardPrintingIds'])) {
          throw new AuthRequestError('AUTH_BODY_INVALID', 400);
        }
        name = readDeckName(body.name);
        characterPrintingIds = readPrintingIdArray(body.characterPrintingIds, MAX_CHARACTER_SLOTS);
        cardPrintingIds = readPrintingIdArray(body.cardPrintingIds, MAX_DECK_CARDS);
      } else if (matched.kind === 'decks-update') {
        const body = await readAuthJsonObject(request);
        if (
          !hasOnlyObjectKeys(body, [
            'deckId',
            'expectedVersion',
            'name',
            'characterPrintingIds',
            'cardPrintingIds',
          ])
        ) {
          throw new AuthRequestError('AUTH_BODY_INVALID', 400);
        }
        deckId = readDeckId(body.deckId);
        expectedVersion = readExpectedVersion(body.expectedVersion);
        name = readDeckName(body.name);
        characterPrintingIds = readPrintingIdArray(body.characterPrintingIds, MAX_CHARACTER_SLOTS);
        cardPrintingIds = readPrintingIdArray(body.cardPrintingIds, MAX_DECK_CARDS);
      } else if (matched.kind === 'decks-delete') {
        const body = await readAuthJsonObject(request);
        if (!hasOnlyObjectKeys(body, ['deckId', 'expectedVersion'])) {
          throw new AuthRequestError('AUTH_BODY_INVALID', 400);
        }
        deckId = readDeckId(body.deckId);
        expectedVersion = readExpectedVersion(body.expectedVersion);
      }

      const config = createSessionRuntimeConfig(bindings);
      const profile = resolveCookieProfile(config.appEnvironment, request.url);
      const resolution = await resolvePrincipal(request, config, profile, dependencies);
      if ('response' in resolution) return resolution.response;
      const accountId = resolution.principal.accountId;

      const deckStore = dependencies.createDeckStore(config.storeCredential, request.signal);

      if (matched.kind === 'owned-cards') {
        const cards = await listOwnedCards(deckStore, { accountId });
        return deckJson(ownedCardsBody(cards), 200);
      }

      if (matched.kind === 'decks-list') {
        const decks = await listSavedDecks(deckStore, { accountId });
        return deckJson(savedDecksBody(decks), 200);
      }

      if (matched.kind === 'decks-create') {
        if (
          idempotencyKey === undefined ||
          name === undefined ||
          characterPrintingIds === undefined ||
          cardPrintingIds === undefined
        ) {
          throw new AuthRequestError('AUTH_BODY_INVALID', 400);
        }
        let outcome;
        try {
          outcome = await createDeckDraft(deckStore, {
            accountId,
            name,
            characterPrintingIds,
            cardPrintingIds,
            idempotencyKey,
          });
        } catch (error) {
          if (error instanceof DeckManagementError) return deckManagementErrorResponse(error);
          throw error;
        }
        return deckJson(
          { deckId: outcome.deckId, version: outcome.version, updatedAt: outcome.updatedAt },
          201,
        );
      }

      if (matched.kind === 'decks-update') {
        if (
          deckId === undefined ||
          expectedVersion === undefined ||
          name === undefined ||
          characterPrintingIds === undefined ||
          cardPrintingIds === undefined
        ) {
          throw new AuthRequestError('AUTH_BODY_INVALID', 400);
        }
        let outcome;
        try {
          outcome = await updateDeckDraft(deckStore, {
            accountId,
            deckId,
            expectedVersion,
            name,
            characterPrintingIds,
            cardPrintingIds,
          });
        } catch (error) {
          if (error instanceof DeckManagementError) return deckManagementErrorResponse(error);
          throw error;
        }
        if (outcome.outcome === 'not_found') {
          return deckJson({ error: 'DECK_NOT_FOUND' }, 404);
        }
        if (outcome.outcome === 'version_mismatch') {
          return deckJson({ error: 'DECK_VERSION_MISMATCH', version: outcome.version }, 409);
        }
        return deckJson(
          { deckId: outcome.deckId, version: outcome.version, updatedAt: outcome.updatedAt },
          200,
        );
      }

      // decks-delete
      if (deckId === undefined || expectedVersion === undefined) {
        throw new AuthRequestError('AUTH_BODY_INVALID', 400);
      }
      const outcome = await deleteDeckDraft(deckStore, { accountId, deckId, expectedVersion });
      if (outcome.outcome === 'version_mismatch') {
        return deckJson({ error: 'DECK_VERSION_MISMATCH', version: outcome.version }, 409);
      }
      return deckJson({ deleted: true }, 200);
    } catch (error) {
      if (error instanceof AuthRequestError) {
        return deckJson({ error: error.code }, error.status);
      }
      if (error instanceof SessionRuntimeConfigError) return unavailable();
      if (error instanceof DeckStoreError) return unavailable();
      return unavailable();
    }
  };
}

export const handleDeckRequest = createDeckRequestHandler();
