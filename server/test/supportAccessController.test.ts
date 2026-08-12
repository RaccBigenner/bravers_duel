import { describe, expect, it, vi } from 'vitest';
import { generateOpaqueToken } from '../src/auth/sessionCrypto';
import type {
  SessionPrincipal,
  SessionStore,
  SessionStoreCredential,
} from '../src/auth/supabaseSessionStore';
import { AUTH_CLIENT_HEADER, AUTH_CLIENT_HEADER_VALUE } from '../src/http/authRequest';
import {
  createSupportAccessRequestHandler,
  type SupportAccessBindings,
  type SupportAccessDependencies,
} from '../src/http/supportAccessController';
import type {
  SupportTicketLookupResult,
  SupportTicketStore,
  SupportTicketSubmitResult,
} from '../src/support/supportTicketStore';
import type {
  SupportMessageListResult,
  SupportMessagePostResult,
  SupportMessageStore,
} from '../src/support/supportMessageStore';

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

function localBindings(): SupportAccessBindings {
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

function fakeStore(overrides: Partial<SessionStore> = {}): SessionStore {
  return {
    createBootstrap: vi.fn(async () => ({ attemptId: SESSION_ID })),
    claimBootstrap: vi.fn(async () => ({ state: 'invalid' }) as const),
    claimBootstrapCandidates: vi.fn(async () => ({ state: 'invalid' }) as const),
    releaseBootstrapClaim: vi.fn(async () => true),
    resetBootstrapAfterAuthDelete: vi.fn(async () => false),
    completeGuestSession: vi.fn(async () => ({ state: 'invalid' }) as const),
    resolveSession: vi.fn(async () => null),
    resolveSessionCandidates: vi.fn(async () => principal),
    validateSessionVersion: vi.fn(async () => false),
    revokeSession: vi.fn(async () => null),
    ...overrides,
  };
}

const CREATED_RESULT: SupportTicketSubmitResult = {
  state: 'created',
  ticketId: '55555555-6666-4777-8888-999999999999',
  receiptId: 'SUP-20260811-000000',
  submittedAt: '2026-08-11T00:00:00Z',
};

function fakeTicketStore(
  results: readonly SupportTicketSubmitResult[] = [CREATED_RESULT],
  lookupResult: SupportTicketLookupResult = { state: 'not_found' },
): {
  store: SupportTicketStore;
  submitTicket: ReturnType<typeof vi.fn>;
  findTicketIdByReceipt: ReturnType<typeof vi.fn>;
} {
  let call = 0;
  const submitTicket = vi.fn(async () => {
    const result = results[Math.min(call, results.length - 1)];
    call++;
    return result;
  });
  const listTickets = vi.fn(async () => []);
  const updateTicketStatus = vi.fn(async () => ({ state: 'not_found' as const }));
  const findTicketIdByReceipt = vi.fn(async () => lookupResult);
  return {
    store: { submitTicket, listTickets, updateTicketStatus, findTicketIdByReceipt },
    submitTicket,
    findTicketIdByReceipt,
  };
}

const THREAD_MESSAGE = {
  messageId: '1',
  sender: 'admin' as const,
  body: 'ご連絡ありがとうございます。確認しています。',
  createdAt: '2026-08-12T00:00:00.000Z',
};

function fakeMessageStore(
  listResult: SupportMessageListResult = { state: 'ok', messages: [THREAD_MESSAGE] },
  postResult: SupportMessagePostResult = {
    state: 'created',
    message: { messageId: '2', sender: 'player', body: '返信します', createdAt: '2026-08-12T00:01:00.000Z' },
  },
): { store: SupportMessageStore; listMessages: ReturnType<typeof vi.fn>; postMessage: ReturnType<typeof vi.fn> } {
  const listMessages = vi.fn(async () => listResult);
  const postMessage = vi.fn(async () => postResult);
  return { store: { listMessages, postMessage }, listMessages, postMessage };
}

function testFlow(
  sessionStore = fakeStore(),
  ticketResults: readonly SupportTicketSubmitResult[] = [CREATED_RESULT],
  randomDigits: readonly number[] = [1, 2, 3, 4, 5, 6],
  now: Date = new Date(Date.UTC(2026, 7, 11)),
  lookupResult: SupportTicketLookupResult = { state: 'not_found' },
  messageStoreOverrides: { listResult?: SupportMessageListResult; postResult?: SupportMessagePostResult } = {},
) {
  const createStore = vi.fn((_credential: SessionStoreCredential, _signal: AbortSignal) => sessionStore);
  const ticket = fakeTicketStore(ticketResults, lookupResult);
  const createTicketStore = vi.fn((_credential: SessionStoreCredential, _signal: AbortSignal) => ticket.store);
  const message = fakeMessageStore(messageStoreOverrides.listResult, messageStoreOverrides.postResult);
  const createMessageStore = vi.fn((_credential: SessionStoreCredential, _signal: AbortSignal) => message.store);
  let digitIndex = 0;
  const randomDigit = vi.fn(() => randomDigits[digitIndex++ % randomDigits.length]);
  const dependencies = {
    createStore,
    createTicketStore,
    createMessageStore,
    randomDigit,
    now: () => now,
  } satisfies SupportAccessDependencies;

  return {
    handle: createSupportAccessRequestHandler(dependencies),
    createStore,
    createTicketStore,
    submitTicket: ticket.submitTicket,
    findTicketIdByReceipt: ticket.findTicketIdByReceipt,
    listMessages: message.listMessages,
    postMessage: message.postMessage,
  };
}

interface RequestOptions {
  path: string;
  method?: string;
  origin?: string | null;
  fetchSite?: string | null;
  clientHeader?: string | null;
  contentType?: string | null;
  cookie?: string;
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
  if (options.cookie) headers.set('Cookie', options.cookie);
  return new Request(`${ORIGIN}${options.path}`, {
    method,
    headers,
    ...(method === 'POST' ? { body: options.body ?? submissionBody() } : {}),
  });
}

function submissionBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    category: 'bug',
    kind: 'response_required',
    body: '対戦中にカードが引けません',
    diagnostics: {},
    ...overrides,
  });
}

const SESSION_COOKIE = `bd_session_local=${SESSION_TOKEN}`;

describe('OLG-406 support access controller', () => {
  it('未知pathは処理せずnullを返す（他コントローラへ委譲する）', async () => {
    const flow = testFlow();
    const response = await flow.handle(req({ path: '/unrelated' }), localBindings());
    expect(response).toBeNull();
  });

  it('GETは405 Allow:POSTを返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({ path: '/support/ticket', method: 'GET', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(405);
    expect(response?.headers.get('Allow')).toBe('POST');
  });

  it('unsafe originを検査し、sessionが無ければ401を返す', async () => {
    const flow = testFlow();
    const wrongOrigin = await flow.handle(
      req({ path: '/support/ticket', origin: 'https://evil.example' }),
      localBindings(),
    );
    expect(wrongOrigin?.status).toBe(403);

    const noSession = await flow.handle(req({ path: '/support/ticket' }), localBindings());
    expect(noSession?.status).toBe(401);
    expect(noSession?.headers.get('Cache-Control')).toBe('private, no-store');
    expect(flow.submitTicket).not.toHaveBeenCalled();
  });

  it('bodyに余分なキーがあると400を返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({ path: '/support/ticket', cookie: SESSION_COOKIE, body: JSON.stringify({ ...JSON.parse(submissionBody()), extra: true }) }),
      localBindings(),
    );
    expect(response?.status).toBe(400);
    expect(flow.submitTicket).not.toHaveBeenCalled();
  });

  it('categoryが未知ならCATEGORY_INVALIDで400、bodyが空ならBODY_EMPTY、DBへは書かない', async () => {
    const flow = testFlow();
    const badCategory = await flow.handle(
      req({ path: '/support/ticket', cookie: SESSION_COOKIE, body: submissionBody({ category: 'unknown' }) }),
      localBindings(),
    );
    expect(badCategory?.status).toBe(400);
    expect(await badCategory?.json()).toEqual({ error: 'CATEGORY_INVALID' });

    const emptyBody = await flow.handle(
      req({ path: '/support/ticket', cookie: SESSION_COOKIE, body: submissionBody({ body: '   ' }) }),
      localBindings(),
    );
    expect(emptyBody?.status).toBe(400);
    expect(await emptyBody?.json()).toEqual({ error: 'BODY_EMPTY' });
    expect(flow.submitTicket).not.toHaveBeenCalled();
  });

  it('診断情報に未知keyや対戦情報の片方欠けがあるとDIAGNOSTICS_INVALIDで400を返す', async () => {
    const flow = testFlow();
    const unknownKey = await flow.handle(
      req({
        path: '/support/ticket',
        cookie: SESSION_COOKIE,
        body: submissionBody({ diagnostics: { secretToken: 'x' } }),
      }),
      localBindings(),
    );
    expect(unknownKey?.status).toBe(400);
    expect(await unknownKey?.json()).toEqual({ error: 'DIAGNOSTICS_INVALID' });

    const halfMatchInfo = await flow.handle(
      req({
        path: '/support/ticket',
        cookie: SESSION_COOKIE,
        body: submissionBody({ diagnostics: { matchId: 'match-1' } }),
      }),
      localBindings(),
    );
    expect(halfMatchInfo?.status).toBe(400);
    expect(flow.submitTicket).not.toHaveBeenCalled();
  });

  it('成功時は200で受付番号とkindを返し、trim後のbodyと診断情報をstoreへ渡す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({
        path: '/support/ticket',
        cookie: SESSION_COOKIE,
        body: submissionBody({
          body: '  空白付き本文  ',
          diagnostics: { matchId: 'match-1', eventSequence: 3, os: 'iOS' },
        }),
      }),
      localBindings(),
    );
    expect(response?.status).toBe(200);
    expect(response?.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await response?.json()).toEqual({
      type: 'supportTicket',
      receiptId: CREATED_RESULT.receiptId,
      kind: 'response_required',
    });
    expect(flow.submitTicket).toHaveBeenCalledTimes(1);
    const call = flow.submitTicket.mock.calls[0][0];
    expect(call.accountId).toBe(ACCOUNT_ID);
    expect(call.category).toBe('bug');
    expect(call.kind).toBe('response_required');
    expect(call.body).toBe('空白付き本文');
    expect(call.diagnostics).toEqual({ matchId: 'match-1', eventSequence: 3, os: 'iOS' });
    expect(call.receiptId).toBe('SUP-20260811-123456');
  });

  it('receipt_id衝突は新しい受付番号で再送し、成功したら200を返す', async () => {
    const flow = testFlow(
      fakeStore(),
      [{ state: 'receipt_conflict' }, CREATED_RESULT],
      [1, 2, 3, 4, 5, 6, 9, 8, 7, 6, 5, 4],
    );
    const response = await flow.handle(
      req({ path: '/support/ticket', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(200);
    expect(flow.submitTicket).toHaveBeenCalledTimes(2);
    const [first, second] = flow.submitTicket.mock.calls.map((call) => call[0].receiptId);
    expect(first).not.toBe(second);
  });

  it('receipt_id衝突が続くと503を返す（上限まで再送する）', async () => {
    const flow = testFlow(fakeStore(), [{ state: 'receipt_conflict' }]);
    const response = await flow.handle(
      req({ path: '/support/ticket', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(503);
    expect(flow.submitTicket).toHaveBeenCalledTimes(5);
  });

  it('storeがinvalidを返したら再送せず503を返す', async () => {
    const flow = testFlow(fakeStore(), [{ state: 'invalid' }]);
    const response = await flow.handle(
      req({ path: '/support/ticket', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(503);
    expect(flow.submitTicket).toHaveBeenCalledTimes(1);
  });
});

const THREAD_TICKET_ID = '55555555-6666-4777-8888-999999999999';
const RECEIPT_ID = 'SUP-20260811-000000';
const THREAD_PATH = '/support/ticket/thread';
const REPLY_PATH = '/support/ticket/reply';

function threadReq(overrides: Partial<RequestOptions> = {}): Request {
  return req({
    path: THREAD_PATH,
    cookie: SESSION_COOKIE,
    body: JSON.stringify({ receiptId: RECEIPT_ID }),
    ...overrides,
  });
}

function replyReq(overrides: Partial<RequestOptions> = {}): Request {
  return req({
    path: REPLY_PATH,
    cookie: SESSION_COOKIE,
    body: JSON.stringify({ receiptId: RECEIPT_ID, body: '返信します' }),
    ...overrides,
  });
}

describe('OLG-406 残り: player側の返信スレッド閲覧・追記（ログイン確認つき）', () => {
  it('GETは405 Allow:POSTを返す（threadもreplyも）', async () => {
    const flow = testFlow();
    expect((await flow.handle(threadReq({ method: 'GET' }), localBindings()))?.status).toBe(405);
    expect((await flow.handle(replyReq({ method: 'GET' }), localBindings()))?.status).toBe(405);
  });

  it('未ログイン（sessionクッキー無し）は401を返し、ticket/messageストアには触れない', async () => {
    const flow = testFlow();
    const threadResponse = await flow.handle(threadReq({ cookie: undefined }), localBindings());
    expect(threadResponse?.status).toBe(401);
    expect(flow.findTicketIdByReceipt).not.toHaveBeenCalled();

    const replyResponse = await flow.handle(replyReq({ cookie: undefined }), localBindings());
    expect(replyResponse?.status).toBe(401);
    expect(flow.postMessage).not.toHaveBeenCalled();
  });

  it('bodyの形式が不正なら400を返す（受付番号の形式違反・余分なキー）', async () => {
    const flow = testFlow();
    const badReceipt = await flow.handle(
      threadReq({ body: JSON.stringify({ receiptId: 'not-a-receipt' }) }),
      localBindings(),
    );
    expect(badReceipt?.status).toBe(400);

    const extraKey = await flow.handle(
      replyReq({ body: JSON.stringify({ receiptId: RECEIPT_ID, body: '返信します', extra: true }) }),
      localBindings(),
    );
    expect(extraKey?.status).toBe(400);
  });

  it('他人の受付番号・存在しない受付番号は404を返し、本文を漏らさない', async () => {
    const flow = testFlow(fakeStore(), [CREATED_RESULT], undefined, undefined, { state: 'not_found' });
    const threadResponse = await flow.handle(threadReq(), localBindings());
    expect(threadResponse?.status).toBe(404);
    expect(await threadResponse?.json()).toEqual({ error: 'SUPPORT_TICKET_NOT_FOUND' });
    expect(flow.listMessages).not.toHaveBeenCalled();

    const replyResponse = await flow.handle(replyReq(), localBindings());
    expect(replyResponse?.status).toBe(404);
    expect(flow.postMessage).not.toHaveBeenCalled();
  });

  it('所有者確認が通ればスレッドを200で返す', async () => {
    const flow = testFlow(fakeStore(), [CREATED_RESULT], undefined, undefined, {
      state: 'found',
      ticketId: THREAD_TICKET_ID,
    });
    const response = await flow.handle(threadReq(), localBindings());
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({
      type: 'supportMessageList',
      messages: [
        {
          messageId: '1',
          sender: 'admin',
          body: 'ご連絡ありがとうございます。確認しています。',
          createdAtEpochMs: Date.parse('2026-08-12T00:00:00.000Z'),
        },
      ],
    });
    expect(flow.findTicketIdByReceipt).toHaveBeenCalledWith(ACCOUNT_ID, RECEIPT_ID);
    expect(flow.listMessages).toHaveBeenCalledWith(THREAD_TICKET_ID);
  });

  it('所有者確認が通れば返信をsender=playerで保存し、200で返す', async () => {
    const flow = testFlow(fakeStore(), [CREATED_RESULT], undefined, undefined, {
      state: 'found',
      ticketId: THREAD_TICKET_ID,
    });
    const response = await flow.handle(replyReq(), localBindings());
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({
      messageId: '2',
      sender: 'player',
      body: '返信します',
      createdAtEpochMs: Date.parse('2026-08-12T00:01:00.000Z'),
    });
    expect(flow.postMessage).toHaveBeenCalledWith(THREAD_TICKET_ID, 'player', '返信します');
  });
});
