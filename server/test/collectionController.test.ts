import { describe, expect, it, vi } from 'vitest';
import type { StarterDefinition } from '@bravers/engine';
import { generateOpaqueToken } from '../src/auth/sessionCrypto';
import type {
  SessionPrincipal,
  SessionStore,
  SessionStoreCredential,
} from '../src/auth/supabaseSessionStore';
import { AUTH_CLIENT_HEADER, AUTH_CLIENT_HEADER_VALUE } from '../src/http/authRequest';
import {
  createCollectionRequestHandler,
  type CollectionBindings,
  type CollectionDependencies,
} from '../src/http/collectionController';
import type {
  ClaimFreeStarterInput,
  ClaimFreeStarterResult,
  IssueCardInstanceInput,
  IssueCardInstanceResult,
  OwnershipBpLedgerStore,
} from '../src/ledger/ownershipBpLedgerStore';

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

function localBindings(): CollectionBindings {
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

// data/starters.json上の実starterはすべてstatus: 'candidate'(社長採決前)なので、
// 中身の組み立て(starterContents)だけ実物のdeckName('剣聖の一閃')を借り、statusはテスト用に released にする。
const RELEASED_SLASH: StarterDefinition = {
  starterId: 'STARTER_SLASH',
  version: 1,
  status: 'released',
  nameKey: 'starter.slash.name',
  name: '剣聖の一閃',
  playstyle: '攻め',
  summary: 'テスト用',
  deckName: '剣聖の一閃',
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

function fakeLedgerStore(overrides: Partial<OwnershipBpLedgerStore> = {}): OwnershipBpLedgerStore {
  return {
    async issueCardInstance(input: IssueCardInstanceInput): Promise<IssueCardInstanceResult> {
      return { outcome: 'issued', instanceId: input.instanceId, publicSerialNo: 1, version: 1 };
    },
    async transferCardInstance() {
      throw new Error('not used by collectionController tests');
    },
    async recordBpTransaction() {
      throw new Error('not used by collectionController tests');
    },
    async claimFreeStarter(input: ClaimFreeStarterInput): Promise<ClaimFreeStarterResult> {
      return {
        outcome: 'claimed',
        starterId: input.starterId,
        starterVersion: input.starterVersion,
        referenceId: input.referenceId,
      };
    },
    async reservePackOrder() {
      throw new Error('not used by collectionController tests');
    },
    async finalizePackOrder() {
      throw new Error('not used by collectionController tests');
    },
    async sellCardInstanceToNpc() {
      throw new Error('not used by collectionController tests');
    },
    async buyCardInstanceFromNpc() {
      throw new Error('not used by collectionController tests');
    },
    async recordAdminAuditLog() {
      throw new Error('not used by collectionController tests');
    },
    async listNpcStockInstances() {
      throw new Error('not used by collectionController tests');
    },
    ...overrides,
  };
}

function testFlow(
  sessionStore = fakeSessionStore(),
  ledgerStore = fakeLedgerStore(),
  catalog: StarterDefinition[] = [RELEASED_SLASH],
) {
  const createStore = vi.fn(
    (_credential: SessionStoreCredential, _signal: AbortSignal) => sessionStore,
  );
  const createLedgerStore = vi.fn(
    (_credential: SessionStoreCredential, _signal: AbortSignal) => ledgerStore,
  );
  const starterCatalog = vi.fn(() => catalog);
  const dependencies = {
    createStore,
    createLedgerStore,
    starterCatalog,
  } satisfies CollectionDependencies;

  return {
    handle: createCollectionRequestHandler(dependencies),
    createStore,
    createLedgerStore,
    starterCatalog,
  };
}

interface ClaimRequestOptions {
  path?: string;
  origin?: string | null;
  fetchSite?: string | null;
  clientHeader?: string | null;
  contentType?: string | null;
  cookie?: string;
  body?: BodyInit;
}

function claimRequest(options: ClaimRequestOptions = {}): Request {
  const headers = new Headers();
  if (options.origin !== null) headers.set('Origin', options.origin ?? ORIGIN);
  if (options.fetchSite !== null) {
    headers.set('Sec-Fetch-Site', options.fetchSite ?? 'same-origin');
  }
  if (options.clientHeader !== null) {
    headers.set(AUTH_CLIENT_HEADER, options.clientHeader ?? AUTH_CLIENT_HEADER_VALUE);
  }
  if (options.contentType !== null) {
    headers.set('Content-Type', options.contentType ?? 'application/json');
  }
  if (options.cookie) headers.set('Cookie', options.cookie);
  return new Request(`${ORIGIN}${options.path ?? '/me/starter/claim'}`, {
    method: 'POST',
    headers,
    body: options.body ?? '{"starterId":"STARTER_SLASH"}',
  });
}

interface CatalogRequestOptions {
  path?: string;
  fetchSite?: string | null;
  clientHeader?: string | null;
}

function catalogRequest(options: CatalogRequestOptions = {}): Request {
  const headers = new Headers();
  if (options.fetchSite !== null) {
    headers.set('Sec-Fetch-Site', options.fetchSite ?? 'same-origin');
  }
  if (options.clientHeader !== null) {
    headers.set(AUTH_CLIENT_HEADER, options.clientHeader ?? AUTH_CLIENT_HEADER_VALUE);
  }
  return new Request(`${ORIGIN}${options.path ?? '/collection/starters'}`, {
    method: 'GET',
    headers,
  });
}

describe('OLG-202 collection controller', () => {
  it('未知のpathはnullを返し他のcontrollerへ委譲する', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      new Request(`${ORIGIN}/unrelated`, { method: 'GET' }),
      localBindings(),
    );
    expect(response).toBeNull();
  });

  it('GET catalogはsession解決なしでカタログを返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(catalogRequest(), localBindings());

    expect(response?.status).toBe(200);
    const body = (await response?.json()) as { type: string; starters: unknown[] };
    expect(body.type).toBe('starterCatalog');
    expect(body.starters).toEqual([
      {
        starterId: 'STARTER_SLASH',
        version: 1,
        nameKey: 'starter.slash.name',
        name: '剣聖の一閃',
        playstyle: '攻め',
        summary: 'テスト用',
        contents: expect.any(Array),
      },
    ]);
    expect(flow.createStore).not.toHaveBeenCalled();
    expect(flow.createLedgerStore).not.toHaveBeenCalled();
  });

  it('catalogもFetch Metadata/固定headerを検査する', async () => {
    const flow = testFlow();
    const crossSite = await flow.handle(
      catalogRequest({ fetchSite: 'cross-site' }),
      localBindings(),
    );
    const missingHeader = await flow.handle(
      catalogRequest({ clientHeader: null }),
      localBindings(),
    );
    const methodNotAllowed = await flow.handle(
      new Request(`${ORIGIN}/collection/starters`, {
        method: 'POST',
        headers: {
          'Sec-Fetch-Site': 'same-origin',
          [AUTH_CLIENT_HEADER]: AUTH_CLIENT_HEADER_VALUE,
        },
      }),
      localBindings(),
    );

    expect(crossSite?.status).toBe(403);
    expect(missingHeader?.status).toBe(403);
    expect(methodNotAllowed?.status).toBe(405);
    expect(methodNotAllowed?.headers.get('Allow')).toBe('GET');
  });

  it('claimはOrigin/Fetch Metadata/body形式をsession解決より先に拒否する', async () => {
    const flow = testFlow();
    const cases: Array<[string, Request, number]> = [
      ['Origin欠損', claimRequest({ origin: null }), 403],
      ['cross-site', claimRequest({ fetchSite: 'cross-site' }), 403],
      ['固定header欠損', claimRequest({ clientHeader: null }), 403],
      ['非JSON', claimRequest({ contentType: 'text/plain' }), 403],
      ['object以外', claimRequest({ body: '[]' }), 400],
      ['未知key', claimRequest({ body: '{"starterId":"STARTER_SLASH","extra":1}' }), 400],
      ['starterId欠損', claimRequest({ body: '{}' }), 400],
      ['starterIdが小文字', claimRequest({ body: '{"starterId":"starter_slash"}' }), 400],
      ['GETのclaim route', new Request(`${ORIGIN}/me/starter/claim`, { method: 'GET' }), 405],
    ];

    for (const [label, request, status] of cases) {
      const response = await flow.handle(request, localBindings());
      expect(response?.status, label).toBe(status);
    }
    expect(flow.createStore).not.toHaveBeenCalled();
    expect(flow.createLedgerStore).not.toHaveBeenCalled();
  });

  it('claimはsession cookieが無ければ401', async () => {
    const flow = testFlow();
    const response = await flow.handle(claimRequest(), localBindings());
    expect(response?.status).toBe(401);
    expect(await response?.json()).toEqual({ error: 'SESSION_REQUIRED' });
    expect(flow.createLedgerStore).not.toHaveBeenCalled();
  });

  it('claim成功でaccount単位のstarterを発行し、instanceIdsを返す', async () => {
    const sessionStore = fakeSessionStore({
      resolveSessionCandidates: vi.fn(async () => principal),
    });
    const claimFreeStarter = vi.fn(async (input: ClaimFreeStarterInput) => ({
      outcome: 'claimed' as const,
      starterId: input.starterId,
      starterVersion: input.starterVersion,
      referenceId: input.referenceId,
    }));
    const issueCardInstance = vi.fn(async (input: IssueCardInstanceInput) => ({
      outcome: 'issued' as const,
      instanceId: input.instanceId,
      publicSerialNo: 1,
      version: 1,
    }));
    const ledgerStore = fakeLedgerStore({ claimFreeStarter, issueCardInstance });
    const flow = testFlow(sessionStore, ledgerStore);

    const response = await flow.handle(
      claimRequest({ cookie: `bd_session_local=${SESSION_TOKEN}` }),
      localBindings(),
    );

    expect(response?.status).toBe(201);
    const body = (await response?.json()) as { starterId: string; instanceIds: string[] };
    expect(body.starterId).toBe('STARTER_SLASH');
    expect(body.instanceIds.length).toBeGreaterThan(0);
    expect(claimFreeStarter).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: ACCOUNT_ID, starterId: 'STARTER_SLASH' }),
    );
    for (const call of issueCardInstance.mock.calls) {
      const input = call[0] as IssueCardInstanceInput;
      expect(input.ownerAccountId).toBe(ACCOUNT_ID);
    }
    expect(flow.createLedgerStore.mock.invocationCallOrder[0]).toBeGreaterThan(
      flow.createStore.mock.invocationCallOrder[0]!,
    );
  });

  it('既に別starterをclaim済みなら409で通知しinstanceを発行しない', async () => {
    const sessionStore = fakeSessionStore({
      resolveSessionCandidates: vi.fn(async () => principal),
    });
    const issueCardInstance = vi.fn();
    const ledgerStore = fakeLedgerStore({
      issueCardInstance,
      claimFreeStarter: async () => ({
        outcome: 'already_claimed',
        starterId: 'STARTER_CHOIR',
        starterVersion: 1,
        referenceId: `starter-free-${ACCOUNT_ID}`,
      }),
    });
    const flow = testFlow(sessionStore, ledgerStore);

    const response = await flow.handle(
      claimRequest({ cookie: `bd_session_local=${SESSION_TOKEN}` }),
      localBindings(),
    );

    expect(response?.status).toBe(409);
    expect(await response?.json()).toEqual({
      error: 'STARTER_ALREADY_CLAIMED',
      claimedStarterId: 'STARTER_CHOIR',
    });
    expect(issueCardInstance).not.toHaveBeenCalled();
  });

  it('存在しないstarterIdは404、未採決(candidate)は403', async () => {
    const sessionStore = fakeSessionStore({
      resolveSessionCandidates: vi.fn(async () => principal),
    });
    const flow = testFlow(sessionStore, fakeLedgerStore(), [
      { ...RELEASED_SLASH, status: 'candidate' },
    ]);

    const notFound = await flow.handle(
      claimRequest({
        cookie: `bd_session_local=${SESSION_TOKEN}`,
        body: '{"starterId":"NOT_A_STARTER"}',
      }),
      localBindings(),
    );
    const notReleased = await flow.handle(
      claimRequest({ cookie: `bd_session_local=${SESSION_TOKEN}` }),
      localBindings(),
    );

    expect(notFound?.status).toBe(404);
    expect(await notFound?.json()).toEqual({ error: 'STARTER_NOT_FOUND' });
    expect(notReleased?.status).toBe(403);
    expect(await notReleased?.json()).toEqual({ error: 'STARTER_NOT_RELEASED' });
  });

  it('応答headerはCache-Control: private, no-storeを固定する', async () => {
    const flow = testFlow();
    const response = await flow.handle(catalogRequest(), localBindings());
    expect(response?.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response?.headers.get('Pragma')).toBe('no-cache');
    expect(response?.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });
});
