import { describe, expect, it, vi } from 'vitest';
import { generateOpaqueToken } from '../src/auth/sessionCrypto';
import { AUTH_CLIENT_HEADER, AUTH_CLIENT_HEADER_VALUE } from '../src/http/authRequest';
import {
  createNpcStockAdminRequestHandler,
  type NpcStockAdminBindings,
  type NpcStockAdminDependencies,
} from '../src/http/npcStockAdminController';
import type { OwnershipBpLedgerStore } from '../src/ledger/ownershipBpLedgerStore';

const ORIGIN = 'http://127.0.0.1:8787';
const ADMIN_TOKEN = 'test-only-npc-system-seed-admin-token';
const PRINTING_ID = '1-A030-C';

function keyring(keyVersion: number, byte: number): string {
  return JSON.stringify({
    activeVersion: keyVersion,
    keys: [{ keyVersion, material: generateOpaqueToken((bytes) => bytes.fill(byte)) }],
  });
}

function localBindings(overrides: Partial<NpcStockAdminBindings> = {}): NpcStockAdminBindings {
  return {
    APP_ENV: 'local',
    APP_ORIGIN: ORIGIN,
    SUPABASE_URL: 'http://127.0.0.1:54321',
    SUPABASE_AUTH_KEY: 'sb_publishable_local-test',
    SUPABASE_SECRET_KEY: 'sb_secret_local-test',
    SESSION_HMAC_KEYS: keyring(1, 1),
    SESSION_ENCRYPTION_KEYS: keyring(2, 2),
    NPC_SYSTEM_SEED_ADMIN_TOKEN: ADMIN_TOKEN,
    ...overrides,
  };
}

function validBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    batchId: 'vol1-launch',
    printingId: PRINTING_ID,
    quantity: 3,
    reason: '初期安全在庫',
    approvedBy: 'racc',
    alreadyIssuedInWindow: 0,
    hardCapPerWindow: 100,
    ...overrides,
  };
}

interface RequestOptions {
  method?: string;
  origin?: string | null;
  fetchSite?: string | null;
  clientHeader?: string | null;
  contentType?: string | null;
  authorization?: string | null;
  body?: BodyInit;
}

function req(options: RequestOptions = {}): Request {
  const method = options.method ?? 'POST';
  const headers = new Headers();
  if (options.origin !== null) headers.set('Origin', options.origin ?? ORIGIN);
  if (options.contentType !== null) {
    headers.set('Content-Type', options.contentType ?? 'application/json');
  }
  if (options.fetchSite !== null) headers.set('Sec-Fetch-Site', options.fetchSite ?? 'same-origin');
  if (options.clientHeader !== null) {
    headers.set(AUTH_CLIENT_HEADER, options.clientHeader ?? AUTH_CLIENT_HEADER_VALUE);
  }
  if (options.authorization !== null && options.authorization !== undefined) {
    headers.set('Authorization', options.authorization);
  }
  return new Request(`${ORIGIN}/admin/npc-stock/seed`, {
    method,
    headers,
    ...(method === 'GET' || method === 'HEAD'
      ? {}
      : { body: options.body ?? JSON.stringify(validBody()) }),
  });
}

function fakeLedgerStore(overrides: Partial<OwnershipBpLedgerStore> = {}): OwnershipBpLedgerStore {
  return {
    async issueCardInstance() {
      throw new Error('issueCardInstance not stubbed');
    },
    async transferCardInstance() {
      throw new Error('not used');
    },
    async recordBpTransaction() {
      throw new Error('not used');
    },
    async claimFreeStarter() {
      throw new Error('not used');
    },
    async reservePackOrder() {
      throw new Error('not used');
    },
    async finalizePackOrder() {
      throw new Error('not used');
    },
    async sellCardInstanceToNpc() {
      throw new Error('not used');
    },
    async buyCardInstanceFromNpc() {
      throw new Error('not used');
    },
    async recordAdminAuditLog() {
      throw new Error('recordAdminAuditLog not stubbed');
    },
    async listNpcStockInstances() {
      throw new Error('not used');
    },
    ...overrides,
  };
}

function testFlow(storeOverrides: Partial<OwnershipBpLedgerStore> = {}) {
  const store = fakeLedgerStore(storeOverrides);
  const createLedgerStore = vi.fn(() => store);
  const dependencies = { createLedgerStore } satisfies NpcStockAdminDependencies;
  return { handle: createNpcStockAdminRequestHandler(dependencies), createLedgerStore };
}

describe('OLG-209残り NPC stock admin controller (POST /admin/npc-stock/seed)', () => {
  it('未知pathは処理せずnullを返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      new Request(`${ORIGIN}/admin/npc-stock/other`, { method: 'POST' }),
      localBindings(),
    );
    expect(response).toBeNull();
  });

  it('GETはMETHOD_NOT_ALLOWEDで拒否する', async () => {
    const flow = testFlow();
    const response = await flow.handle(req({ method: 'GET' }), localBindings());
    expect(response?.status).toBe(405);
    expect(await response?.json()).toEqual({ error: 'METHOD_NOT_ALLOWED' });
  });

  it('token未設定の環境は常に503(fail closed)', async () => {
    const flow = testFlow();
    const response = await flow.handle(req(), localBindings({ NPC_SYSTEM_SEED_ADMIN_TOKEN: undefined }));
    expect(response?.status).toBe(503);
    expect(flow.createLedgerStore).not.toHaveBeenCalled();
  });

  it('Authorizationヘッダーが無い/不一致だと403で拒否する', async () => {
    const flow = testFlow();
    const noAuth = await flow.handle(req({ authorization: null }), localBindings());
    expect(noAuth?.status).toBe(403);

    const wrongAuth = await flow.handle(req({ authorization: 'Bearer wrong-token' }), localBindings());
    expect(wrongAuth?.status).toBe(403);
    expect(flow.createLedgerStore).not.toHaveBeenCalled();
  });

  it('same-originでない/CSRF headerが揃わないrequestは拒否する', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({ authorization: `Bearer ${ADMIN_TOKEN}`, clientHeader: null }),
      localBindings(),
    );
    expect(response?.status).toBe(403);
    expect(flow.createLedgerStore).not.toHaveBeenCalled();
  });

  it('本文が不正形式ならAUTH_BODY_INVALIDで拒否する', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({ authorization: `Bearer ${ADMIN_TOKEN}`, body: JSON.stringify(validBody({ quantity: 0 })) }),
      localBindings(),
    );
    expect(response?.status).toBe(400);
    expect(await response?.json()).toEqual({ error: 'AUTH_BODY_INVALID' });
  });

  it('未知keyを含む本文はAUTH_BODY_INVALIDで拒否する', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({
        authorization: `Bearer ${ADMIN_TOKEN}`,
        body: JSON.stringify({ ...validBody(), extra: 'nope' }),
      }),
      localBindings(),
    );
    expect(response?.status).toBe(400);
  });

  it('hard cap超過はrunSystemSeedBatchの却下をそのまま409へ変換する', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({
        authorization: `Bearer ${ADMIN_TOKEN}`,
        body: JSON.stringify(validBody({ alreadyIssuedInWindow: 95, hardCapPerWindow: 100, quantity: 10 })),
      }),
      localBindings(),
    );
    expect(response?.status).toBe(409);
    expect(await response?.json()).toEqual({ error: 'SYSTEM_SEED_HARD_CAP_EXCEEDED', remaining: 5 });
  });

  it('承認されたtokenと妥当な本文はseededを200で返す', async () => {
    let issuedCount = 0;
    const flow = testFlow({
      issueCardInstance: async (input) => {
        issuedCount += 1;
        return { outcome: 'issued', instanceId: input.instanceId, publicSerialNo: issuedCount, version: 1 };
      },
      recordAdminAuditLog: async () => ({ outcome: 'recorded', auditId: 42 }),
    });

    const response = await flow.handle(req({ authorization: `Bearer ${ADMIN_TOKEN}` }), localBindings());

    expect(response?.status).toBe(200);
    const parsed = (await response?.json()) as { outcome: string; instanceIds: string[]; auditId: number };
    expect(parsed.outcome).toBe('seeded');
    expect(parsed.instanceIds).toHaveLength(3);
    expect(parsed.auditId).toBe(42);
    expect(flow.createLedgerStore).toHaveBeenCalledOnce();
  });
});
