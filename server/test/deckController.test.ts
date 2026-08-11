import { describe, expect, it, vi } from 'vitest';
import { sampleDeck } from '@bravers/engine';
import { generateOpaqueToken } from '../src/auth/sessionCrypto';
import type {
  SessionPrincipal,
  SessionStore,
  SessionStoreCredential,
} from '../src/auth/supabaseSessionStore';
import { AUTH_CLIENT_HEADER, AUTH_CLIENT_HEADER_VALUE } from '../src/http/authRequest';
import {
  createDeckRequestHandler,
  type DeckBindings,
  type DeckDependencies,
} from '../src/http/deckController';
import type {
  CreateSavedDeckInput,
  DeckStore,
  DeleteSavedDeckInput,
  UpdateSavedDeckInput,
} from '../src/ledger/deckStore';

const ORIGIN = 'http://127.0.0.1:8787';
const ACCOUNT_ID = '33333333-4444-4555-8666-777777777777';
const SESSION_ID = '44444444-5555-4666-8777-888888888888';
const DECK_ID = '55555555-6666-4777-8888-999999999999';
const LEGAL_DECK = sampleDeck(2);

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

function localBindings(): DeckBindings {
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

function fakeSessionStore(overrides: Partial<SessionStore> = {}): SessionStore {
  return {
    createBootstrap: vi.fn(async () => ({ attemptId: SESSION_ID })),
    claimBootstrap: vi.fn(async () => ({ state: 'invalid' }) as const),
    claimBootstrapCandidates: vi.fn(async () => ({ state: 'invalid' }) as const),
    releaseBootstrapClaim: vi.fn(async () => true),
    resetBootstrapAfterAuthDelete: vi.fn(async () => false),
    completeGuestSession: vi.fn(async () => ({ state: 'invalid' }) as const),
    resolveSession: vi.fn(async () => null),
    resolveSessionCandidates: vi.fn(async () => null),
    validateSessionVersion: vi.fn(async () => false),
    revokeSession: vi.fn(async () => null),
    ...overrides,
  };
}

function fakeDeckStore(overrides: Partial<DeckStore> = {}): DeckStore {
  return {
    async listOwnedCards() {
      const counts = new Map<string, number>();
      for (const printingId of [...LEGAL_DECK.characterIds, ...LEGAL_DECK.cardIds]) {
        counts.set(printingId, (counts.get(printingId) ?? 0) + 1);
      }
      return [...counts].map(([printingId, count]) => ({ printingId, count }));
    },
    async listSavedDecks() {
      return [];
    },
    async createSavedDeck(input: CreateSavedDeckInput) {
      return { outcome: 'created' as const, deckId: input.deckId, version: 1, updatedAt: '2026-08-11T00:00:00.000Z' };
    },
    async updateSavedDeck(input: UpdateSavedDeckInput) {
      return { outcome: 'updated' as const, deckId: input.deckId, version: input.expectedVersion + 1, updatedAt: '2026-08-11T01:00:00.000Z' };
    },
    async deleteSavedDeck(_input: DeleteSavedDeckInput) {
      return { outcome: 'deleted' as const };
    },
    ...overrides,
  };
}

function testFlow(sessionStore = fakeSessionStore(), deckStore = fakeDeckStore()) {
  const createStore = vi.fn((_credential: SessionStoreCredential, _signal: AbortSignal) => sessionStore);
  const createDeckStore = vi.fn((_credential: SessionStoreCredential, _signal: AbortSignal) => deckStore);
  const dependencies = { createStore, createDeckStore } satisfies DeckDependencies;
  return { handle: createDeckRequestHandler(dependencies), createStore, createDeckStore };
}

interface RequestOptions {
  path: string;
  method: 'GET' | 'POST';
  origin?: string | null;
  fetchSite?: string | null;
  clientHeader?: string | null;
  contentType?: string | null;
  cookie?: string;
  idempotencyKey?: string | null;
  body?: BodyInit;
}

function req(options: RequestOptions): Request {
  const headers = new Headers();
  if (options.fetchSite !== null) headers.set('Sec-Fetch-Site', options.fetchSite ?? 'same-origin');
  if (options.clientHeader !== null) {
    headers.set(AUTH_CLIENT_HEADER, options.clientHeader ?? AUTH_CLIENT_HEADER_VALUE);
  }
  if (options.method === 'POST') {
    if (options.origin !== null) headers.set('Origin', options.origin ?? ORIGIN);
    if (options.contentType !== null) {
      headers.set('Content-Type', options.contentType ?? 'application/json');
    }
    if (options.idempotencyKey !== null) {
      headers.set('Idempotency-Key', options.idempotencyKey ?? 'idem-1');
    }
  }
  if (options.cookie) headers.set('Cookie', options.cookie);
  return new Request(`${ORIGIN}${options.path}`, {
    method: options.method,
    headers,
    ...(options.method === 'POST' ? { body: options.body ?? '{}' } : {}),
  });
}

const COOKIE = `bd_session_local=${SESSION_TOKEN}`;

describe('OLG-207 deck controller', () => {
  it('未知のpathはnullを返し他のcontrollerへ委譲する', async () => {
    const flow = testFlow();
    const response = await flow.handle(new Request(`${ORIGIN}/unrelated`, { method: 'GET' }), localBindings());
    expect(response).toBeNull();
  });

  it('GET /me/cardsはsession cookieが無ければ401', async () => {
    const flow = testFlow();
    const response = await flow.handle(req({ path: '/me/cards', method: 'GET' }), localBindings());
    expect(response?.status).toBe(401);
    expect(await response?.json()).toEqual({ error: 'SESSION_REQUIRED' });
  });

  it('GET /me/cardsは所持カードをprintingId単位で返す', async () => {
    const sessionStore = fakeSessionStore({ resolveSessionCandidates: vi.fn(async () => principal) });
    const flow = testFlow(sessionStore);
    const response = await flow.handle(
      req({ path: '/me/cards', method: 'GET', cookie: COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(200);
    const body = (await response?.json()) as { type: string; cards: unknown[] };
    expect(body.type).toBe('ownedCards');
    expect(body.cards.length).toBeGreaterThan(0);
  });

  it('GET /me/decksは保存済みデッキ一覧を返す', async () => {
    const sessionStore = fakeSessionStore({ resolveSessionCandidates: vi.fn(async () => principal) });
    const flow = testFlow(sessionStore);
    const response = await flow.handle(
      req({ path: '/me/decks', method: 'GET', cookie: COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ type: 'savedDecks', decks: [] });
  });

  it('POST /me/decksはOrigin/Fetch Metadata/Idempotency-Keyをsession解決より先に検査する', async () => {
    const flow = testFlow();
    const body = JSON.stringify({
      name: 'マイデッキ',
      characterPrintingIds: LEGAL_DECK.characterIds,
      cardPrintingIds: LEGAL_DECK.cardIds,
    });
    const cases: Array<[string, Request, number]> = [
      ['Origin欠損', req({ path: '/me/decks', method: 'POST', origin: null, body }), 403],
      ['cross-site', req({ path: '/me/decks', method: 'POST', fetchSite: 'cross-site', body }), 403],
      ['Idempotency-Key欠損', req({ path: '/me/decks', method: 'POST', idempotencyKey: null, body }), 400],
      ['未知key', req({ path: '/me/decks', method: 'POST', body: '{"name":"x","characterPrintingIds":[],"cardPrintingIds":[],"extra":1}' }), 400],
      ['name欠損', req({ path: '/me/decks', method: 'POST', body: '{"characterPrintingIds":[],"cardPrintingIds":[]}' }), 400],
    ];
    for (const [label, request, status] of cases) {
      const response = await flow.handle(request, localBindings());
      expect(response?.status, label).toBe(status);
    }
    expect(flow.createStore).not.toHaveBeenCalled();
  });

  it('POST /me/decksは合法かつ所持内のデッキを作成し201を返す', async () => {
    const sessionStore = fakeSessionStore({ resolveSessionCandidates: vi.fn(async () => principal) });
    const createSavedDeck = vi.fn(async (input: CreateSavedDeckInput) => ({
      outcome: 'created' as const,
      deckId: input.deckId,
      version: 1,
      updatedAt: '2026-08-11T00:00:00.000Z',
    }));
    const flow = testFlow(sessionStore, fakeDeckStore({ createSavedDeck }));
    const response = await flow.handle(
      req({
        path: '/me/decks',
        method: 'POST',
        cookie: COOKIE,
        body: JSON.stringify({
          name: 'マイデッキ',
          characterPrintingIds: LEGAL_DECK.characterIds,
          cardPrintingIds: LEGAL_DECK.cardIds,
        }),
      }),
      localBindings(),
    );
    expect(response?.status).toBe(201);
    const body = (await response?.json()) as { deckId: string; version: number };
    expect(body.version).toBe(1);
    expect(createSavedDeck).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: ACCOUNT_ID, name: 'マイデッキ' }),
    );
  });

  it('POST /me/decksは40枚に満たないデッキを422 DECK_ILLEGALで拒否する', async () => {
    const sessionStore = fakeSessionStore({ resolveSessionCandidates: vi.fn(async () => principal) });
    const flow = testFlow(sessionStore);
    const response = await flow.handle(
      req({
        path: '/me/decks',
        method: 'POST',
        cookie: COOKIE,
        body: JSON.stringify({
          name: 'ダメなデッキ',
          characterPrintingIds: LEGAL_DECK.characterIds,
          cardPrintingIds: LEGAL_DECK.cardIds.slice(0, 5),
        }),
      }),
      localBindings(),
    );
    expect(response?.status).toBe(422);
    const body = (await response?.json()) as { error: string };
    expect(body.error).toBe('DECK_ILLEGAL');
  });

  it('POST /me/decksは所持していないカードを含むデッキを409 DECK_CARDS_NOT_OWNEDで拒否する', async () => {
    const sessionStore = fakeSessionStore({ resolveSessionCandidates: vi.fn(async () => principal) });
    const flow = testFlow(sessionStore, fakeDeckStore({ async listOwnedCards() { return []; } }));
    const response = await flow.handle(
      req({
        path: '/me/decks',
        method: 'POST',
        cookie: COOKIE,
        body: JSON.stringify({
          name: 'マイデッキ',
          characterPrintingIds: LEGAL_DECK.characterIds,
          cardPrintingIds: LEGAL_DECK.cardIds,
        }),
      }),
      localBindings(),
    );
    expect(response?.status).toBe(409);
    expect(((await response?.json()) as { error: string }).error).toBe('DECK_CARDS_NOT_OWNED');
  });

  it('POST /me/decks/updateはversion不一致を409で返す', async () => {
    const sessionStore = fakeSessionStore({ resolveSessionCandidates: vi.fn(async () => principal) });
    const flow = testFlow(
      sessionStore,
      fakeDeckStore({ async updateSavedDeck() { return { outcome: 'version_mismatch' as const, version: 3 }; } }),
    );
    const response = await flow.handle(
      req({
        path: '/me/decks/update',
        method: 'POST',
        cookie: COOKIE,
        body: JSON.stringify({
          deckId: DECK_ID,
          expectedVersion: 1,
          name: '改名後',
          characterPrintingIds: LEGAL_DECK.characterIds,
          cardPrintingIds: LEGAL_DECK.cardIds,
        }),
      }),
      localBindings(),
    );
    expect(response?.status).toBe(409);
    expect(await response?.json()).toEqual({ error: 'DECK_VERSION_MISMATCH', version: 3 });
  });

  it('POST /me/decks/updateは他人のデッキを404 DECK_NOT_FOUNDで返す', async () => {
    const sessionStore = fakeSessionStore({ resolveSessionCandidates: vi.fn(async () => principal) });
    const flow = testFlow(
      sessionStore,
      fakeDeckStore({ async updateSavedDeck() { return { outcome: 'not_found' as const }; } }),
    );
    const response = await flow.handle(
      req({
        path: '/me/decks/update',
        method: 'POST',
        cookie: COOKIE,
        body: JSON.stringify({
          deckId: DECK_ID,
          expectedVersion: 1,
          name: '改名後',
          characterPrintingIds: LEGAL_DECK.characterIds,
          cardPrintingIds: LEGAL_DECK.cardIds,
        }),
      }),
      localBindings(),
    );
    expect(response?.status).toBe(404);
  });

  it('POST /me/decks/deleteは削除成功でdeleted:trueを返す', async () => {
    const sessionStore = fakeSessionStore({ resolveSessionCandidates: vi.fn(async () => principal) });
    const deleteSavedDeck = vi.fn(async () => ({ outcome: 'deleted' as const }));
    const flow = testFlow(sessionStore, fakeDeckStore({ deleteSavedDeck }));
    const response = await flow.handle(
      req({
        path: '/me/decks/delete',
        method: 'POST',
        cookie: COOKIE,
        body: JSON.stringify({ deckId: DECK_ID, expectedVersion: 1 }),
      }),
      localBindings(),
    );
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ deleted: true });
    expect(deleteSavedDeck).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: ACCOUNT_ID, deckId: DECK_ID, expectedVersion: 1 }),
    );
  });

  it('応答headerはCache-Control: private, no-storeを固定する', async () => {
    const sessionStore = fakeSessionStore({ resolveSessionCandidates: vi.fn(async () => principal) });
    const flow = testFlow(sessionStore);
    const response = await flow.handle(
      req({ path: '/me/decks', method: 'GET', cookie: COOKIE }),
      localBindings(),
    );
    expect(response?.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response?.headers.get('Pragma')).toBe('no-cache');
    expect(response?.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });
});
