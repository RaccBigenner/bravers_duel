import { describe, expect, it, vi } from 'vitest';
import { generateOpaqueToken } from '../src/auth/sessionCrypto';
import { AUTH_CLIENT_HEADER, AUTH_CLIENT_HEADER_VALUE } from '../src/http/authRequest';
import {
  createSupportAdminAccessRequestHandler,
  type SupportAdminAccessBindings,
  type SupportAdminAccessDependencies,
} from '../src/http/supportAdminAccessController';
import type {
  SupportTicketAdminStatusUpdateResult,
  SupportTicketAdminSummary,
  SupportTicketStore,
} from '../src/support/supportTicketStore';

const ORIGIN = 'http://127.0.0.1:8787';
const ADMIN_TOKEN = 'test-only-support-admin-token';

const opaqueToken = (byte: number) =>
  generateOpaqueToken((bytes) => {
    bytes.fill(byte);
    return bytes;
  });

function keyring(keyVersion: number, byte: number): string {
  return JSON.stringify({
    activeVersion: keyVersion,
    keys: [{ keyVersion, material: opaqueToken(byte) }],
  });
}

function localBindings(overrides: Partial<SupportAdminAccessBindings> = {}): SupportAdminAccessBindings {
  return {
    APP_ENV: 'local',
    APP_ORIGIN: ORIGIN,
    SUPABASE_URL: 'http://127.0.0.1:54321',
    SUPABASE_AUTH_KEY: 'sb_publishable_local-test',
    SUPABASE_SECRET_KEY: 'sb_secret_local-test',
    SESSION_HMAC_KEYS: keyring(1, 1),
    SESSION_ENCRYPTION_KEYS: keyring(2, 2),
    SUPPORT_TICKET_ADMIN_TOKEN: ADMIN_TOKEN,
    ...overrides,
  };
}

const TICKET: SupportTicketAdminSummary = {
  ticketId: '55555555-6666-4777-8888-999999999999',
  receiptId: 'SUP-20260811-000000',
  category: 'bug',
  kind: 'response_required',
  status: 'open',
  body: 'ログインできません',
  submittedAt: '2026-08-11T00:00:00.000Z',
};

function testFlow(
  tickets: readonly SupportTicketAdminSummary[] = [TICKET],
  statusResult: SupportTicketAdminStatusUpdateResult = { state: 'updated', ticketId: TICKET.ticketId, status: 'in_progress' },
) {
  const listTickets = vi.fn(async () => tickets as SupportTicketAdminSummary[]);
  const updateTicketStatus = vi.fn(async () => statusResult);
  const store = { submitTicket: vi.fn(), listTickets, updateTicketStatus } as unknown as SupportTicketStore;
  const createTicketStore = vi.fn(() => store);
  const dependencies = { createTicketStore } satisfies SupportAdminAccessDependencies;
  return {
    handle: createSupportAdminAccessRequestHandler(dependencies),
    listTickets,
    updateTicketStatus,
    createTicketStore,
  };
}

interface RequestOptions {
  path: string;
  method?: string;
  origin?: string | null;
  fetchSite?: string | null;
  clientHeader?: string | null;
  contentType?: string | null;
  authorization?: string | null;
  body?: BodyInit;
}

function req(options: RequestOptions): Request {
  const method = options.method ?? 'POST';
  const headers = new Headers();
  if (method === 'POST') {
    if (options.origin !== null) headers.set('Origin', options.origin ?? ORIGIN);
    if (options.contentType !== null) {
      headers.set('Content-Type', options.contentType ?? 'application/json');
    }
  }
  if (options.fetchSite !== null) headers.set('Sec-Fetch-Site', options.fetchSite ?? 'same-origin');
  if (options.clientHeader !== null) {
    headers.set(AUTH_CLIENT_HEADER, options.clientHeader ?? AUTH_CLIENT_HEADER_VALUE);
  }
  if (options.authorization !== null && options.authorization !== undefined) {
    headers.set('Authorization', options.authorization);
  }
  return new Request(`${ORIGIN}${options.path}`, {
    method,
    headers,
    ...(method === 'POST' ? { body: options.body ?? '{}' } : {}),
  });
}

const listBody = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ status: null, before: null, limit: null, ...over });

const statusBody = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ ticketId: TICKET.ticketId, status: 'in_progress', note: null, ...over });

describe('OLG-406 残り: support admin access controller', () => {
  it('未知pathは処理せずnullを返す（他コントローラへ委譲する）', async () => {
    const flow = testFlow();
    const response = await flow.handle(req({ path: '/unrelated' }), localBindings());
    expect(response).toBeNull();
  });

  for (const path of ['/support/admin/tickets/list', '/support/admin/tickets/status']) {
    it(`GET ${path}は405 Allow:POSTを返す`, async () => {
      const flow = testFlow();
      const response = await flow.handle(req({ path, method: 'GET' }), localBindings());
      expect(response?.status).toBe(405);
      expect(response?.headers.get('Allow')).toBe('POST');
    });

    it(`${path}はSUPPORT_TICKET_ADMIN_TOKEN未設定の環境では503で拒否する（fail closed）`, async () => {
      const flow = testFlow();
      const response = await flow.handle(
        req({ path, authorization: `Bearer ${ADMIN_TOKEN}`, body: path.endsWith('list') ? listBody() : statusBody() }),
        localBindings({ SUPPORT_TICKET_ADMIN_TOKEN: undefined }),
      );
      expect(response?.status).toBe(503);
      expect(await response?.json()).toEqual({ error: 'SUPPORT_TICKET_ADMIN_UNAVAILABLE' });
      expect(flow.listTickets).not.toHaveBeenCalled();
      expect(flow.updateTicketStatus).not.toHaveBeenCalled();
    });

    it(`${path}はAuthorizationが無い/一致しないと403で拒否する`, async () => {
      const flow = testFlow();
      const missing = await flow.handle(
        req({ path, authorization: null, body: path.endsWith('list') ? listBody() : statusBody() }),
        localBindings(),
      );
      expect(missing?.status).toBe(403);
      expect(await missing?.json()).toEqual({ error: 'SUPPORT_TICKET_ADMIN_TOKEN_INVALID' });

      const wrong = await flow.handle(
        req({
          path,
          authorization: 'Bearer not-the-token',
          body: path.endsWith('list') ? listBody() : statusBody(),
        }),
        localBindings(),
      );
      expect(wrong?.status).toBe(403);
      expect(flow.listTickets).not.toHaveBeenCalled();
      expect(flow.updateTicketStatus).not.toHaveBeenCalled();
    });

    it(`${path}はunsafe origin検査（Origin不一致・Sec-Fetch-Site不一致）で403を返す`, async () => {
      const flow = testFlow();
      const response = await flow.handle(
        req({
          path,
          origin: 'https://evil.example',
          authorization: `Bearer ${ADMIN_TOKEN}`,
          body: path.endsWith('list') ? listBody() : statusBody(),
        }),
        localBindings(),
      );
      expect(response?.status).toBe(403);
      expect(flow.listTickets).not.toHaveBeenCalled();
      expect(flow.updateTicketStatus).not.toHaveBeenCalled();
    });
  }

  it('正しいtokenで一覧を取得し、submittedAtEpochMsへ変換して返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({ path: '/support/admin/tickets/list', authorization: `Bearer ${ADMIN_TOKEN}`, body: listBody() }),
      localBindings(),
    );
    expect(response?.status).toBe(200);
    expect(response?.headers.get('Cache-Control')).toBe('no-store');
    expect(await response?.json()).toEqual({
      type: 'supportTicketAdminList',
      tickets: [
        {
          ticketId: TICKET.ticketId,
          receiptId: TICKET.receiptId,
          category: TICKET.category,
          kind: TICKET.kind,
          status: TICKET.status,
          body: TICKET.body,
          submittedAtEpochMs: Date.parse(TICKET.submittedAt),
        },
      ],
    });
    expect(flow.listTickets).toHaveBeenCalledWith({ status: null, beforeIsoTimestamp: null, limit: 50 });
  });

  it('一覧はstatus/before/limitのfilterをそのままstoreへ渡す', async () => {
    const flow = testFlow();
    const before = '2026-08-11T12:00:00.000Z';
    await flow.handle(
      req({
        path: '/support/admin/tickets/list',
        authorization: `Bearer ${ADMIN_TOKEN}`,
        body: listBody({ status: 'open', before, limit: 10 }),
      }),
      localBindings(),
    );
    expect(flow.listTickets).toHaveBeenCalledWith({
      status: 'open',
      beforeIsoTimestamp: new Date(Date.parse(before)).toISOString(),
      limit: 10,
    });
  });

  it('一覧は本文が不正（未知status・余分key）なら400を返す', async () => {
    const flow = testFlow();
    for (const body of [
      listBody({ status: 'archived' }),
      JSON.stringify({ status: null, before: null, limit: null, extra: true }),
    ]) {
      const response = await flow.handle(
        req({ path: '/support/admin/tickets/list', authorization: `Bearer ${ADMIN_TOKEN}`, body }),
        localBindings(),
      );
      expect(response?.status, body).toBe(400);
    }
    expect(flow.listTickets).not.toHaveBeenCalled();
  });

  it('正しいtokenと本文であれば状態を書き換えて返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({ path: '/support/admin/tickets/status', authorization: `Bearer ${ADMIN_TOKEN}`, body: statusBody() }),
      localBindings(),
    );
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ ticketId: TICKET.ticketId, status: 'in_progress' });
    expect(flow.updateTicketStatus).toHaveBeenCalledWith(TICKET.ticketId, 'in_progress', null);
  });

  it('存在しないticketIdは404を返す', async () => {
    const flow = testFlow([TICKET], { state: 'not_found' });
    const response = await flow.handle(
      req({ path: '/support/admin/tickets/status', authorization: `Bearer ${ADMIN_TOKEN}`, body: statusBody() }),
      localBindings(),
    );
    expect(response?.status).toBe(404);
    expect(await response?.json()).toEqual({ error: 'SUPPORT_TICKET_NOT_FOUND' });
  });

  it('状態遷移は本文が不正（未知status・不正なticketId・余分key）なら400を返す', async () => {
    const flow = testFlow();
    for (const body of [
      statusBody({ status: 'archived' }),
      statusBody({ ticketId: 'not-a-uuid' }),
      JSON.stringify({ ticketId: TICKET.ticketId, status: 'open', note: null, extra: true }),
    ]) {
      const response = await flow.handle(
        req({ path: '/support/admin/tickets/status', authorization: `Bearer ${ADMIN_TOKEN}`, body }),
        localBindings(),
      );
      expect(response?.status, body).toBe(400);
    }
    expect(flow.updateTicketStatus).not.toHaveBeenCalled();
  });
});
