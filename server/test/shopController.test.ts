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
  createShopRequestHandler,
  type ShopBindings,
  type ShopDependencies,
} from '../src/http/shopController';
import type {
  FinalizePackOrderInput,
  IssueCardInstanceInput,
  OwnershipBpLedgerStore,
  RecordBpTransactionInput,
  ReservePackOrderInput,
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

function localBindings(): ShopBindings {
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
  let balance = 10_000;
  return {
    async issueCardInstance(input: IssueCardInstanceInput) {
      return { outcome: 'issued' as const, instanceId: input.instanceId, publicSerialNo: 1, version: 1 };
    },
    async transferCardInstance() {
      throw new Error('not used by shopController tests');
    },
    async recordBpTransaction(input: RecordBpTransactionInput) {
      if (balance + input.delta < 0) return { outcome: 'insufficient_balance' as const, balance };
      balance += input.delta;
      return { outcome: 'recorded' as const, transactionId: 1, balanceAfter: balance };
    },
    async claimFreeStarter() {
      throw new Error('not used by shopController tests');
    },
    async reservePackOrder(input: ReservePackOrderInput) {
      return { outcome: 'reserved' as const, referenceId: input.referenceId, pityState: 'NORMAL' as const, pityCounterBefore: 0 };
    },
    async finalizePackOrder(input: FinalizePackOrderInput) {
      return {
        outcome: 'finalized' as const,
        pityState: 'NORMAL' as const,
        drawnPrintingIds: input.drawnPrintingIds,
        pityCounterAfter: input.pityCounterAfter,
      };
    },
    async sellCardInstanceToNpc() {
      throw new Error('not used by shopController tests');
    },
    async buyCardInstanceFromNpc() {
      throw new Error('not used by shopController tests');
    },
    async recordAdminAuditLog() {
      throw new Error('not used by shopController tests');
    },
    async listNpcStockInstances() {
      throw new Error('not used by shopController tests');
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
  const dependencies = { createStore, createLedgerStore, starterCatalog } satisfies ShopDependencies;

  return {
    handle: createShopRequestHandler(dependencies),
    createStore,
    createLedgerStore,
    starterCatalog,
  };
}

interface RequestOptions {
  path: string;
  origin?: string | null;
  fetchSite?: string | null;
  clientHeader?: string | null;
  contentType?: string | null;
  idempotencyKey?: string | null;
  cookie?: string;
  body?: BodyInit;
  method?: string;
}

function shopRequest(options: RequestOptions): Request {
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
  if (options.idempotencyKey !== null) {
    headers.set('Idempotency-Key', options.idempotencyKey ?? 'order-1');
  }
  if (options.cookie) headers.set('Cookie', options.cookie);
  const method = options.method ?? 'POST';
  return new Request(`${ORIGIN}${options.path}`, {
    method,
    headers,
    body: method === 'GET' || method === 'HEAD' ? undefined : (options.body ?? '{}'),
  });
}

function purchaseRequest(options: Partial<RequestOptions> = {}): Request {
  return shopRequest({
    path: '/me/starter/purchase',
    body: '{"starterId":"STARTER_SLASH"}',
    ...options,
  });
}

function boosterRequest(options: Partial<RequestOptions> = {}): Request {
  return shopRequest({ path: '/me/booster/open', body: '{}', ...options });
}

function sellRequest(options: Partial<RequestOptions> = {}): Request {
  return shopRequest({
    path: '/me/cards/sell',
    body: '{"printingId":"1-A030-C"}',
    ...options,
  });
}

function buyRequest(options: Partial<RequestOptions> = {}): Request {
  return shopRequest({
    path: '/me/cards/buy',
    body: '{"printingId":"1-A030-C"}',
    ...options,
  });
}

describe('OLG-203/204/208/210 shop controller', () => {
  it('未知のpathはnullを返し他のcontrollerへ委譲する', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      new Request(`${ORIGIN}/unrelated`, { method: 'GET' }),
      localBindings(),
    );
    expect(response).toBeNull();
  });

  it('Origin/Fetch Metadata/body形式/Idempotency-Keyをsession解決より先に検査する', async () => {
    const flow = testFlow();
    const cases: Array<[string, Request, number]> = [
      ['Origin欠損', purchaseRequest({ origin: null }), 403],
      ['cross-site', purchaseRequest({ fetchSite: 'cross-site' }), 403],
      ['固定header欠損', purchaseRequest({ clientHeader: null }), 403],
      ['非JSON', purchaseRequest({ contentType: 'text/plain' }), 403],
      ['Idempotency-Key欠損', purchaseRequest({ idempotencyKey: null }), 400],
      ['Idempotency-Keyが不正な文字種', purchaseRequest({ idempotencyKey: 'order:1' }), 400],
      ['未知key', purchaseRequest({ body: '{"starterId":"STARTER_SLASH","extra":1}' }), 400],
      ['starterId欠損', purchaseRequest({ body: '{}' }), 400],
      ['GETのpurchase route', purchaseRequest({ method: 'GET' }), 405],
    ];

    for (const [label, request, status] of cases) {
      const response = await flow.handle(request, localBindings());
      expect(response?.status, label).toBe(status);
    }
    expect(flow.createStore).not.toHaveBeenCalled();
    expect(flow.createLedgerStore).not.toHaveBeenCalled();
  });

  it('session cookieが無ければ401', async () => {
    const flow = testFlow();
    const response = await flow.handle(purchaseRequest(), localBindings());
    expect(response?.status).toBe(401);
    expect(await response?.json()).toEqual({ error: 'SESSION_REQUIRED' });
    expect(flow.createLedgerStore).not.toHaveBeenCalled();
  });

  it('starter購入成功で1200 BPを引き落としinstanceIdsを返す', async () => {
    const sessionStore = fakeSessionStore({
      resolveSessionCandidates: vi.fn(async () => principal),
    });
    const recordBpTransaction = vi.fn(fakeLedgerStore().recordBpTransaction);
    const ledgerStore = fakeLedgerStore({ recordBpTransaction });
    const flow = testFlow(sessionStore, ledgerStore);

    const response = await flow.handle(
      purchaseRequest({ cookie: `bd_session_local=${SESSION_TOKEN}` }),
      localBindings(),
    );

    expect(response?.status).toBe(201);
    const body = (await response?.json()) as { starterId: string; instanceIds: string[]; balanceAfter: number };
    expect(body.starterId).toBe('STARTER_SLASH');
    expect(body.instanceIds.length).toBeGreaterThan(0);
    expect(recordBpTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: ACCOUNT_ID, delta: -1200 }),
    );
  });

  it('starter購入は残高不足なら409でBP_INSUFFICIENT_BALANCEを返す', async () => {
    const sessionStore = fakeSessionStore({
      resolveSessionCandidates: vi.fn(async () => principal),
    });
    const issueCardInstance = vi.fn();
    const ledgerStore = fakeLedgerStore({
      issueCardInstance,
      recordBpTransaction: async () => ({ outcome: 'insufficient_balance', balance: 10 }),
    });
    const flow = testFlow(sessionStore, ledgerStore);

    const response = await flow.handle(
      purchaseRequest({ cookie: `bd_session_local=${SESSION_TOKEN}` }),
      localBindings(),
    );

    expect(response?.status).toBe(409);
    expect(await response?.json()).toEqual({ error: 'BP_INSUFFICIENT_BALANCE', balance: 10 });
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
      purchaseRequest({
        cookie: `bd_session_local=${SESSION_TOKEN}`,
        body: '{"starterId":"NOT_A_STARTER"}',
      }),
      localBindings(),
    );
    const notReleased = await flow.handle(
      purchaseRequest({ cookie: `bd_session_local=${SESSION_TOKEN}` }),
      localBindings(),
    );

    expect(notFound?.status).toBe(404);
    expect(await notFound?.json()).toEqual({ error: 'STARTER_NOT_FOUND' });
    expect(notReleased?.status).toBe(403);
    expect(await notReleased?.json()).toEqual({ error: 'STARTER_NOT_RELEASED' });
  });

  it('booster開封成功で150 BPを引き落としpityState/printingIds/instanceIdsを返す', async () => {
    const sessionStore = fakeSessionStore({
      resolveSessionCandidates: vi.fn(async () => principal),
    });
    const recordBpTransaction = vi.fn(fakeLedgerStore().recordBpTransaction);
    const ledgerStore = fakeLedgerStore({ recordBpTransaction });
    const flow = testFlow(sessionStore, ledgerStore);

    const response = await flow.handle(
      boosterRequest({ cookie: `bd_session_local=${SESSION_TOKEN}` }),
      localBindings(),
    );

    expect(response?.status).toBe(201);
    const body = (await response?.json()) as {
      pityState: string;
      printingIds: string[];
      instanceIds: string[];
      balanceAfter: number;
    };
    expect(body.pityState).toBe('NORMAL');
    expect(body.printingIds).toHaveLength(5);
    expect(body.instanceIds).toHaveLength(5);
    expect(recordBpTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: ACCOUNT_ID, delta: -150 }),
    );
  });

  it('booster開封は残高不足なら409でBP_INSUFFICIENT_BALANCEを返す', async () => {
    const sessionStore = fakeSessionStore({
      resolveSessionCandidates: vi.fn(async () => principal),
    });
    const reservePackOrder = vi.fn();
    const ledgerStore = fakeLedgerStore({
      reservePackOrder,
      recordBpTransaction: async () => ({ outcome: 'insufficient_balance', balance: 10 }),
    });
    const flow = testFlow(sessionStore, ledgerStore);

    const response = await flow.handle(
      boosterRequest({ cookie: `bd_session_local=${SESSION_TOKEN}` }),
      localBindings(),
    );

    expect(response?.status).toBe(409);
    expect(await response?.json()).toEqual({ error: 'BP_INSUFFICIENT_BALANCE', balance: 10 });
    expect(reservePackOrder).not.toHaveBeenCalled();
  });

  it('booster開封がstale_pity_stateで競合し続けたら503 + Retry-Afterを返す', async () => {
    const sessionStore = fakeSessionStore({
      resolveSessionCandidates: vi.fn(async () => principal),
    });
    const ledgerStore = fakeLedgerStore({
      finalizePackOrder: async () => ({ outcome: 'stale_pity_state' }),
    });
    const flow = testFlow(sessionStore, ledgerStore);

    const response = await flow.handle(
      boosterRequest({ cookie: `bd_session_local=${SESSION_TOKEN}` }),
      localBindings(),
    );

    expect(response?.status).toBe(503);
    expect(response?.headers.get('Retry-After')).toBe('1');
    expect(await response?.json()).toEqual({ error: 'BOOSTER_ORDER_CONTENDED' });
  });

  it('boosterのbodyは空object以外を拒否する(排出テーブルはクライアントから指定させない)', async () => {
    const sessionStore = fakeSessionStore({
      resolveSessionCandidates: vi.fn(async () => principal),
    });
    const flow = testFlow(sessionStore);

    const response = await flow.handle(
      boosterRequest({ cookie: `bd_session_local=${SESSION_TOKEN}`, body: '{"packDefinitionId":"X"}' }),
      localBindings(),
    );

    expect(response?.status).toBe(400);
  });

  it('NPC買取: 売却成功でレアリティ別固定価格を付与しinstanceId/balanceAfterを返す', async () => {
    const sessionStore = fakeSessionStore({
      resolveSessionCandidates: vi.fn(async () => principal),
    });
    const sellCardInstanceToNpc = vi.fn(async () => ({
      outcome: 'settled' as const,
      instanceId: 'inst-1',
      balanceAfter: 1_004,
    }));
    const ledgerStore = fakeLedgerStore({ sellCardInstanceToNpc });
    const flow = testFlow(sessionStore, ledgerStore);

    const response = await flow.handle(
      sellRequest({ cookie: `bd_session_local=${SESSION_TOKEN}` }),
      localBindings(),
    );

    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ instanceId: 'inst-1', priceBp: 4, balanceAfter: 1_004 });
    expect(sellCardInstanceToNpc).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: ACCOUNT_ID, printingId: '1-A030-C', oracleId: '1-A030', priceBp: 4 }),
    );
  });

  it('NPC買取: 未知のprintingIdは400、実在するがカード辞書に無いprintingIdは404', async () => {
    const sessionStore = fakeSessionStore({
      resolveSessionCandidates: vi.fn(async () => principal),
    });
    const flow = testFlow(sessionStore, fakeLedgerStore());

    const malformed = await flow.handle(
      sellRequest({ cookie: `bd_session_local=${SESSION_TOKEN}`, body: '{"printingId":"not-a-printing-id"}' }),
      localBindings(),
    );
    const notFound = await flow.handle(
      sellRequest({ cookie: `bd_session_local=${SESSION_TOKEN}`, body: '{"printingId":"9-Z999-C"}' }),
      localBindings(),
    );

    expect(malformed?.status).toBe(400);
    expect(notFound?.status).toBe(404);
    expect(await notFound?.json()).toEqual({ error: 'PRINTING_NOT_FOUND' });
  });

  it.each([
    ['no_sellable_instance', { outcome: 'no_sellable_instance' as const }, 409, { error: 'NPC_BUYBACK_NO_SELLABLE_INSTANCE' }],
    [
      'account_daily_cap_exceeded',
      { outcome: 'account_daily_cap_exceeded' as const, remainingBp: 10 },
      409,
      { error: 'NPC_BUYBACK_ACCOUNT_DAILY_CAP_EXCEEDED', remainingBp: 10 },
    ],
    [
      'account_oracle_cap_exceeded',
      { outcome: 'account_oracle_cap_exceeded' as const, soldToday: 4 },
      409,
      { error: 'NPC_BUYBACK_ACCOUNT_ORACLE_CAP_EXCEEDED', soldToday: 4 },
    ],
    [
      'global_daily_cap_exceeded',
      { outcome: 'global_daily_cap_exceeded' as const },
      409,
      { error: 'NPC_BUYBACK_GLOBAL_DAILY_CAP_EXCEEDED' },
    ],
  ] as const)('NPC買取: %sは409で理由別のエラーコードを返す', async (_label, outcome, status, expected) => {
    const sessionStore = fakeSessionStore({
      resolveSessionCandidates: vi.fn(async () => principal),
    });
    const ledgerStore = fakeLedgerStore({ sellCardInstanceToNpc: async () => outcome });
    const flow = testFlow(sessionStore, ledgerStore);

    const response = await flow.handle(
      sellRequest({ cookie: `bd_session_local=${SESSION_TOKEN}` }),
      localBindings(),
    );

    expect(response?.status).toBe(status);
    expect(await response?.json()).toEqual(expected);
  });

  it('NPC買取のbodyはprintingId以外・余剰keyを拒否する', async () => {
    const sessionStore = fakeSessionStore({
      resolveSessionCandidates: vi.fn(async () => principal),
    });
    const flow = testFlow(sessionStore);

    const missing = await flow.handle(
      sellRequest({ cookie: `bd_session_local=${SESSION_TOKEN}`, body: '{}' }),
      localBindings(),
    );
    const extra = await flow.handle(
      sellRequest({
        cookie: `bd_session_local=${SESSION_TOKEN}`,
        body: '{"printingId":"1-A030-C","instanceId":"x"}',
      }),
      localBindings(),
    );

    expect(missing?.status).toBe(400);
    expect(extra?.status).toBe(400);
  });

  it('NPCシングル購入: 成功でレアリティ別販売価格を課金しinstanceId/balanceAfterを返す', async () => {
    const sessionStore = fakeSessionStore({
      resolveSessionCandidates: vi.fn(async () => principal),
    });
    const buyCardInstanceFromNpc = vi.fn(async () => ({
      outcome: 'settled' as const,
      instanceId: 'inst-2',
      balanceAfter: 9_985,
    }));
    const ledgerStore = fakeLedgerStore({ buyCardInstanceFromNpc });
    const flow = testFlow(sessionStore, ledgerStore);

    const response = await flow.handle(
      buyRequest({ cookie: `bd_session_local=${SESSION_TOKEN}` }),
      localBindings(),
    );

    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ instanceId: 'inst-2', priceBp: 15, balanceAfter: 9_985 });
    expect(buyCardInstanceFromNpc).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: ACCOUNT_ID, printingId: '1-A030-C', oracleId: '1-A030', priceBp: 15 }),
    );
  });

  it('NPCシングル購入: 未知のprintingIdは400、実在するがカード辞書に無いprintingIdは404', async () => {
    const sessionStore = fakeSessionStore({
      resolveSessionCandidates: vi.fn(async () => principal),
    });
    const flow = testFlow(sessionStore, fakeLedgerStore());

    const malformed = await flow.handle(
      buyRequest({ cookie: `bd_session_local=${SESSION_TOKEN}`, body: '{"printingId":"not-a-printing-id"}' }),
      localBindings(),
    );
    const notFound = await flow.handle(
      buyRequest({ cookie: `bd_session_local=${SESSION_TOKEN}`, body: '{"printingId":"9-Z999-C"}' }),
      localBindings(),
    );

    expect(malformed?.status).toBe(400);
    expect(notFound?.status).toBe(404);
    expect(await notFound?.json()).toEqual({ error: 'PRINTING_NOT_FOUND' });
  });

  it.each([
    ['no_stock', { outcome: 'no_stock' as const }, 409, { error: 'NPC_MARKET_NO_STOCK' }],
    [
      'account_oracle_purchase_cap_exceeded',
      { outcome: 'account_oracle_purchase_cap_exceeded' as const, boughtRecently: 5 },
      409,
      { error: 'NPC_MARKET_ACCOUNT_ORACLE_PURCHASE_CAP_EXCEEDED', boughtRecently: 5 },
    ],
    [
      'insufficient_balance',
      { outcome: 'insufficient_balance' as const, balance: 10 },
      409,
      { error: 'BP_INSUFFICIENT_BALANCE', balance: 10 },
    ],
  ] as const)('NPCシングル購入: %sは409で理由別のエラーコードを返す', async (_label, outcome, status, expected) => {
    const sessionStore = fakeSessionStore({
      resolveSessionCandidates: vi.fn(async () => principal),
    });
    const ledgerStore = fakeLedgerStore({ buyCardInstanceFromNpc: async () => outcome });
    const flow = testFlow(sessionStore, ledgerStore);

    const response = await flow.handle(
      buyRequest({ cookie: `bd_session_local=${SESSION_TOKEN}` }),
      localBindings(),
    );

    expect(response?.status).toBe(status);
    expect(await response?.json()).toEqual(expected);
  });

  it('NPCシングル購入のbodyはprintingId以外・余剰keyを拒否する', async () => {
    const sessionStore = fakeSessionStore({
      resolveSessionCandidates: vi.fn(async () => principal),
    });
    const flow = testFlow(sessionStore);

    const missing = await flow.handle(
      buyRequest({ cookie: `bd_session_local=${SESSION_TOKEN}`, body: '{}' }),
      localBindings(),
    );
    const extra = await flow.handle(
      buyRequest({
        cookie: `bd_session_local=${SESSION_TOKEN}`,
        body: '{"printingId":"1-A030-C","instanceId":"x"}',
      }),
      localBindings(),
    );

    expect(missing?.status).toBe(400);
    expect(extra?.status).toBe(400);
  });

  it('応答headerはCache-Control: private, no-storeを固定する', async () => {
    const sessionStore = fakeSessionStore({
      resolveSessionCandidates: vi.fn(async () => principal),
    });
    const flow = testFlow(sessionStore);
    const response = await flow.handle(
      purchaseRequest({ cookie: `bd_session_local=${SESSION_TOKEN}` }),
      localBindings(),
    );
    expect(response?.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response?.headers.get('Pragma')).toBe('no-cache');
    expect(response?.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });
});
