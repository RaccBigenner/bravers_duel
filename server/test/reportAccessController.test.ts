import { describe, expect, it, vi } from 'vitest';
import { parseReportSubmissionResponse } from '@bravers/protocol';
import { generateOpaqueToken } from '../src/auth/sessionCrypto';
import type {
  SessionPrincipal,
  SessionStore,
  SessionStoreCredential,
} from '../src/auth/supabaseSessionStore';
import { AUTH_CLIENT_HEADER, AUTH_CLIENT_HEADER_VALUE } from '../src/http/authRequest';
import {
  createReportAccessRequestHandler,
  type ChatMessageLookup,
  type ReportAccessBindings,
  type ReportAccessDependencies,
  type ResolvedChatMessage,
} from '../src/http/reportAccessController';
import {
  InMemoryReportSubmissionStore,
  type ReportRecord,
  type ReportStoreInsertResult,
  type ReportSubmissionStore,
} from '../src/moderation/reportSubmissionLogic';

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

function localBindings(): ReportAccessBindings {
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

const KNOWN_MESSAGES: Record<string, ResolvedChatMessage> = {
  'ch-general:target-1': { senderId: 'sender-1', postedAtIso: '2026-08-12T02:59:00.000Z' },
  'ch-general:before-1': { senderId: 'sender-1', postedAtIso: '2026-08-12T02:58:00.000Z' },
  'ch-general:after-1': { senderId: 'sender-2', postedAtIso: '2026-08-12T03:00:00.000Z' },
};

/** テスト用の固定チャットログ。`KNOWN_MESSAGES`に無いmessageIdは見つからない扱い(null)にする。 */
function fakeChatMessages(known: Record<string, ResolvedChatMessage> = KNOWN_MESSAGES): {
  lookup: ChatMessageLookup;
  findMessage: ReturnType<typeof vi.fn>;
} {
  const findMessage = vi.fn(async (channel: string, messageId: string) => known[`${channel}:${messageId}`] ?? null);
  return { lookup: { findMessage }, findMessage };
}

function testFlow(options: {
  sessionStore?: SessionStore;
  chatMessages?: Record<string, ResolvedChatMessage>;
  submissionStore?: ReportSubmissionStore;
  randomDigits?: readonly number[];
  now?: Date;
} = {}) {
  const sessionStore = options.sessionStore ?? fakeStore();
  const createStore = vi.fn((_credential: SessionStoreCredential, _signal: AbortSignal) => sessionStore);
  const chat = fakeChatMessages(options.chatMessages ?? KNOWN_MESSAGES);
  const submissionStore = options.submissionStore ?? new InMemoryReportSubmissionStore();
  const randomDigits = options.randomDigits ?? [1, 2, 3, 4, 5, 6];
  const now = options.now ?? new Date(Date.UTC(2026, 7, 12, 3, 0, 0));
  let digitIndex = 0;
  const randomInt = vi.fn((exclusiveMax: number) => {
    if (exclusiveMax !== 10) throw new Error(`unexpected exclusiveMax: ${exclusiveMax}`);
    return randomDigits[digitIndex++ % randomDigits.length];
  });
  const dependencies = {
    createStore,
    chatMessages: chat.lookup,
    submissionStore,
    randomInt,
    now: () => now,
  } satisfies ReportAccessDependencies;

  return {
    handle: createReportAccessRequestHandler(dependencies),
    createStore,
    findMessage: chat.findMessage,
    submissionStore,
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
    channel: 'ch-general',
    category: 'abusiveLanguage',
    targetMessage: { messageId: 'target-1', body: '対象の発言' },
    contextBefore: [{ messageId: 'before-1', body: '前の発言' }],
    contextAfter: [{ messageId: 'after-1', body: '後の発言' }],
    idempotencyKey: 'report-key-1',
    ...overrides,
  });
}

const SESSION_COOKIE = `bd_session_local=${SESSION_TOKEN}`;

describe('OLG-502 report access controller (POST /chat/report)', () => {
  it('未知pathは処理せずnullを返す（他コントローラへ委譲する）', async () => {
    const flow = testFlow();
    const response = await flow.handle(req({ path: '/unrelated' }), localBindings());
    expect(response).toBeNull();
  });

  it('GETは405 Allow:POSTを返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({ path: '/chat/report', method: 'GET', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(405);
    expect(response?.headers.get('Allow')).toBe('POST');
  });

  it('unsafe originを検査し、bodyが正しい形で送信内容も妥当ならセッションが無くても検査は先に済み401を返す', async () => {
    const flow = testFlow();
    const wrongOrigin = await flow.handle(
      req({ path: '/chat/report', origin: 'https://evil.example' }),
      localBindings(),
    );
    expect(wrongOrigin?.status).toBe(403);

    const noSession = await flow.handle(req({ path: '/chat/report' }), localBindings());
    expect(noSession?.status).toBe(401);
    expect(noSession?.headers.get('Cache-Control')).toBe('private, no-store');
    expect(flow.findMessage).not.toHaveBeenCalled();
  });

  it('bodyに余分なキーや型違反があると400を返す（DBへは書かない）', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({
        path: '/chat/report',
        cookie: SESSION_COOKIE,
        body: JSON.stringify({ ...JSON.parse(submissionBody()), extra: true }),
      }),
      localBindings(),
    );
    expect(response?.status).toBe(400);
    expect(await response?.json()).toEqual({ error: 'AUTH_BODY_INVALID' });
    expect(flow.findMessage).not.toHaveBeenCalled();
  });

  it('対象メッセージ本文が空/上限超過なら業務検査で400を返す', async () => {
    const flow = testFlow();
    const empty = await flow.handle(
      req({
        path: '/chat/report',
        cookie: SESSION_COOKIE,
        body: submissionBody({ targetMessage: { messageId: 'target-1', body: '   ' } }),
      }),
      localBindings(),
    );
    expect(empty?.status).toBe(400);
    expect(await empty?.json()).toEqual({ error: 'TARGET_MESSAGE_BODY_EMPTY' });
    expect(flow.findMessage).not.toHaveBeenCalled();

    const tooLong = await flow.handle(
      req({
        path: '/chat/report',
        cookie: SESSION_COOKIE,
        body: submissionBody({ targetMessage: { messageId: 'target-1', body: 'あ'.repeat(121) } }),
      }),
      localBindings(),
    );
    expect(tooLong?.status).toBe(400);
    expect(await tooLong?.json()).toEqual({ error: 'TARGET_MESSAGE_BODY_TOO_LONG' });
  });

  it('chat_message未着手のため対象メッセージが見つからないと404 TARGET_MESSAGE_NOT_FOUNDを返す', async () => {
    const store = new InMemoryReportSubmissionStore();
    const flow = testFlow({ chatMessages: {}, submissionStore: store });
    const response = await flow.handle(
      req({ path: '/chat/report', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(404);
    expect(await response?.json()).toEqual({ error: 'TARGET_MESSAGE_NOT_FOUND' });
    expect(store.recordCount).toBe(0);
  });

  it('前後文脈のどちらかが見つからなくても404を返す', async () => {
    const flow = testFlow({
      chatMessages: {
        'ch-general:target-1': KNOWN_MESSAGES['ch-general:target-1'],
        'ch-general:before-1': KNOWN_MESSAGES['ch-general:before-1'],
        // after-1 は欠落させる
      },
    });
    const response = await flow.handle(
      req({ path: '/chat/report', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(404);
  });

  it('成功時は200で受付番号・分類を返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({ path: '/chat/report', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(200);
    expect(response?.headers.get('Cache-Control')).toBe('private, no-store');
    const parsed = await response?.json();
    expect(parsed).toEqual({
      type: 'reportSubmission',
      receiptId: 'RPT-20260812-123456',
      category: 'abusiveLanguage',
    });
  });

  it('成功時のレスポンス本文はprotocolのparseReportSubmissionResponseでそのまま読み取れる(wire形式の整合確認)', async () => {
    // 上のテストはハードコードした期待値との構造一致のみを見る。ここでは実際にHTTPを通った
    // bytes(JSON.stringify→JSON.parse後)を、client側が使うのと同じ`@bravers/protocol`の
    // parseReportSubmissionResponseへそのまま渡し、サーバーの応答形とprotocolの型定義が
    // 実際にずれていないか(将来protocol側にキーが増減しても検査できる形で)確認する。
    const flow = testFlow();
    const response = await flow.handle(
      req({ path: '/chat/report', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(200);
    const rawJson = await response?.json();
    const parsed = parseReportSubmissionResponse(rawJson);
    expect(parsed).not.toBeNull();
    expect(parsed).toEqual(rawJson);
  });

  it('同一idempotencyKey・同一内容の再送は証跡を増やさず同じ受付番号を返す(replay)', async () => {
    const store = new InMemoryReportSubmissionStore();
    const flow = testFlow({ submissionStore: store });
    const first = await flow.handle(req({ path: '/chat/report', cookie: SESSION_COOKIE }), localBindings());
    const resend = await flow.handle(req({ path: '/chat/report', cookie: SESSION_COOKIE }), localBindings());

    expect(first?.status).toBe(200);
    expect(resend?.status).toBe(200);
    const firstJson = await first?.json();
    const resendJson = await resend?.json();
    expect(firstJson).toEqual(resendJson);
    // replay分もprotocolのレスポンス型として読み取れることを確認する(整合確認)
    expect(parseReportSubmissionResponse(resendJson)).toEqual(resendJson);
    expect(store.recordCount).toBe(1);
  });

  it('同一idempotencyKeyで内容が違う再送はfail closedで409を返す', async () => {
    const store = new InMemoryReportSubmissionStore();
    const flow = testFlow({ submissionStore: store });
    await flow.handle(req({ path: '/chat/report', cookie: SESSION_COOKIE }), localBindings());
    const tampered = await flow.handle(
      req({
        path: '/chat/report',
        cookie: SESSION_COOKIE,
        body: submissionBody({ category: 'spam' }),
      }),
      localBindings(),
    );
    expect(tampered?.status).toBe(409);
    expect(await tampered?.json()).toEqual({ error: 'IDEMPOTENCY_KEY_CONFLICT' });
    expect(store.recordCount).toBe(1);
  });

  it('受付番号が上限まで衝突し続けたら503を返す', async () => {
    const insert = vi.fn(async (): Promise<ReportStoreInsertResult> => 'receipt_conflict');
    const store: ReportSubmissionStore = {
      async findByIdempotencyKey(): Promise<ReportRecord | null> {
        return null;
      },
      insert,
    };
    const flow = testFlow({ submissionStore: store });
    const response = await flow.handle(
      req({ path: '/chat/report', cookie: SESSION_COOKIE }),
      localBindings(),
    );
    expect(response?.status).toBe(503);
    expect(insert).toHaveBeenCalledTimes(5);
  });
});
