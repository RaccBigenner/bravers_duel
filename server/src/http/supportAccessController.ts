import {
  SUPPORT_TICKET_OPTIONAL_DIAGNOSTIC_FIELDS,
  parseSupportTicketPlayerReplyInput,
  parseSupportTicketResponse,
  parseSupportTicketThreadRequest,
  validateSupportTicketSubmission,
  type SupportMessageListResponse,
  type SupportTicketOptionalDiagnosticField,
} from '@bravers/protocol';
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
import { generateReceiptId } from '../support/supportTicketLogic';
import {
  SupabaseSupportTicketStore,
  SupportTicketStoreError,
  type SupportTicketStore,
} from '../support/supportTicketStore';
import {
  SupabaseSupportMessageStore,
  SupportMessageStoreError,
  type SupportMessageStore,
} from '../support/supportMessageStore';
import {
  AuthRequestError,
  hasOnlyObjectKeys,
  readAuthJsonObject,
  validateUnsafeAuthRequest,
} from './authRequest';

/**
 * OLG-406: 問い合わせ・意見の送信〜受付番号表示（G4）。
 * 設計: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 249行 3.5「問い合わせ・意見」。
 * `queueAccessController.ts`と同じ形（dependency injection・exact validators・fail-closed）
 * に揃える。管理画面キューの配線は別コントローラ（`supportAdminAccessController.ts`）。
 *
 * OLG-406 残り: player側の返信スレッド閲覧・追記（`/support/ticket/thread`・`/support/ticket/reply`）。
 * playerは受付番号(receiptId)しか持たない(管理画面のようにticketIdを直接扱えない)ため、
 * まずsessionからaccountIdを確定させ、`supportTicketStore.findTicketIdByReceipt`で
 * 「そのaccountが所有するticketか」まで検査してからメッセージ層へ渡す。ログイン確認
 * （sessionクッキー）は`resolvePrincipal`を経由する既存の送信フローと同じ関数を再利用する。
 */

const SUBMIT_PATH = '/support/ticket';
const THREAD_PATH = '/support/ticket/thread';
const REPLY_PATH = '/support/ticket/reply';
const MAX_RECEIPT_ID_ATTEMPTS = 5;

/** matchId/eventSequenceは対戦中の自動添付、残りは設計3.5の同意対象の任意項目。 */
const DIAGNOSTIC_STRING_KEYS: readonly SupportTicketOptionalDiagnosticField[] = [
  ...SUPPORT_TICKET_OPTIONAL_DIAGNOSTIC_FIELDS,
];
const DIAGNOSTIC_STRING_MAX_LENGTH = 256;
const MAX_EVENT_SEQUENCE = 1_000_000;

export interface SupportAccessBindings extends SessionRuntimeBindings {}

export interface SupportAccessDependencies {
  createStore(credential: SessionStoreCredential, signal: AbortSignal): SessionStore;
  createTicketStore(credential: SessionStoreCredential, signal: AbortSignal): SupportTicketStore;
  createMessageStore(credential: SessionStoreCredential, signal: AbortSignal): SupportMessageStore;
  randomDigit(): number;
  now(): Date;
}

function secureRandomDigit(): number {
  // 256 = 25.6 * 10なので剰余だけだと偏る。棄却法で[0,10)を一様にする。
  const bytes = new Uint8Array(1);
  let value: number;
  do {
    crypto.getRandomValues(bytes);
    value = bytes[0];
  } while (value >= 250);
  return value % 10;
}

const DEFAULT_DEPENDENCIES = Object.freeze({
  createStore: (credential, signal) =>
    new SupabaseSessionStore(credential, { signal, timeoutMs: 7_000 }),
  createTicketStore: (credential, signal) =>
    new SupabaseSupportTicketStore(credential, { signal, timeoutMs: 7_000 }),
  createMessageStore: (credential, signal) =>
    new SupabaseSupportMessageStore(credential, { signal, timeoutMs: 7_000 }),
  randomDigit: secureRandomDigit,
  now: () => new Date(),
} satisfies SupportAccessDependencies);

function responseHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Pragma', 'no-cache');
  headers.set('X-Content-Type-Options', 'nosniff');
  return headers;
}

function supportJson(body: unknown, status: number, init?: HeadersInit): Response {
  const headers = responseHeaders(init);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), { status, headers });
}

function sessionRequired(profile?: CookieProfile, clear = false): Response {
  const headers = responseHeaders();
  if (profile && clear) {
    headers.append('Set-Cookie', clearOpaqueCookie('session', profile));
  }
  return supportJson({ error: 'SESSION_REQUIRED' }, 401, headers);
}

function integrityFailure(): Response {
  return supportJson({ error: 'SESSION_INTEGRITY_FAILURE' }, 503);
}

function unavailable(): Response {
  return supportJson({ error: 'SUPPORT_ACCESS_UNAVAILABLE' }, 503);
}

function ticketNotFound(): Response {
  return supportJson({ error: 'SUPPORT_TICKET_NOT_FOUND' }, 404);
}

function route(pathname: string): 'submit' | 'thread' | 'reply' | null {
  if (pathname === SUBMIT_PATH) return 'submit';
  if (pathname === THREAD_PATH) return 'thread';
  if (pathname === REPLY_PATH) return 'reply';
  return null;
}

async function resolvePrincipal(
  request: Request,
  config: SessionRuntimeConfig,
  profile: CookieProfile,
  dependencies: SupportAccessDependencies,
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

/**
 * 診断情報はclient側`buildSupportTicketDiagnosticSnapshot`(protocol)が作った値を
 * そのまま送る想定だが、送信bodyはserver側でも独立に検査する（clientを信用しない）。
 * 未知keyや型違反があれば送信全体を拒否する（黙って捨てて意図しない内容を保存しない）。
 */
function sanitizedDiagnostics(value: unknown): Record<string, string | number> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const result: Record<string, string | number> = {};
  for (const [key, raw] of Object.entries(input)) {
    if (key === 'matchId') {
      if (typeof raw !== 'string' || raw.length < 1 || raw.length > 128) return null;
      result.matchId = raw;
      continue;
    }
    if (key === 'eventSequence') {
      if (!Number.isSafeInteger(raw) || (raw as number) < 0 || (raw as number) > MAX_EVENT_SEQUENCE) {
        return null;
      }
      result.eventSequence = raw as number;
      continue;
    }
    if ((DIAGNOSTIC_STRING_KEYS as readonly string[]).includes(key)) {
      if (typeof raw !== 'string' || raw.length < 1 || raw.length > DIAGNOSTIC_STRING_MAX_LENGTH) {
        return null;
      }
      result[key] = raw;
      continue;
    }
    return null;
  }
  // 対戦中の自動添付情報は両方揃って初めて意味を持つ（protocolのbuildSupportTicketDiagnosticSnapshotと同じ形）。
  if (('matchId' in result) !== ('eventSequence' in result)) return null;
  return result;
}

async function submitWithReceiptRetry(
  ticketStore: SupportTicketStore,
  accountId: string,
  category: string,
  kind: string,
  body: string,
  diagnostics: Record<string, string | number>,
  dependencies: SupportAccessDependencies,
): Promise<{ receiptId: string } | null> {
  for (let attempt = 0; attempt < MAX_RECEIPT_ID_ATTEMPTS; attempt++) {
    const submittedAt = dependencies.now();
    const receiptId = generateReceiptId(dependencies.randomDigit, submittedAt);
    const result = await ticketStore.submitTicket({
      accountId,
      receiptId,
      category,
      kind,
      body,
      diagnostics,
      submittedAt,
    });
    if (result.state === 'created') return { receiptId: result.receiptId };
    if (result.state === 'invalid') return null;
    // state === 'receipt_conflict': 次のループで新しい受付番号を作って再送する。
  }
  return null;
}

export function createSupportAccessRequestHandler(
  dependencies: SupportAccessDependencies = DEFAULT_DEPENDENCIES,
): (request: Request, bindings: SupportAccessBindings) => Promise<Response | null> {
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
      return supportJson({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'POST' });
    }

    try {
      const policy = createSessionRequestPolicy(bindings);
      validateUnsafeAuthRequest(request, policy.appOrigin);

      if (matched === 'submit') {
        const rawBody = await readAuthJsonObject(request);
        if (!hasOnlyObjectKeys(rawBody, ['category', 'kind', 'body', 'diagnostics'])) {
          throw new AuthRequestError('AUTH_BODY_INVALID', 400);
        }

        const validation = validateSupportTicketSubmission(rawBody);
        const diagnostics = sanitizedDiagnostics(rawBody.diagnostics);
        if (!validation.ok || diagnostics === null) {
          return supportJson(
            { error: !validation.ok ? validation.reason : 'DIAGNOSTICS_INVALID' },
            400,
          );
        }

        const config = createSessionRuntimeConfig(bindings);
        const profile = resolveCookieProfile(config.appEnvironment, request.url);
        const resolution = await resolvePrincipal(request, config, profile, dependencies);
        if ('response' in resolution) return resolution.response;
        const principal = resolution.principal;

        const ticketStore = dependencies.createTicketStore(config.storeCredential, request.signal);
        const submitted = await submitWithReceiptRetry(
          ticketStore,
          principal.accountId,
          rawBody.category as string,
          rawBody.kind as string,
          validation.body,
          diagnostics,
          dependencies,
        );
        if (!submitted) return unavailable();

        const parsed = parseSupportTicketResponse({
          type: 'supportTicket',
          receiptId: submitted.receiptId,
          kind: rawBody.kind,
        });
        return parsed ? supportJson(parsed, 200) : unavailable();
      }

      // 'thread' / 'reply': まずログイン確認（sessionクッキー）を済ませてからreceiptIdの
      // 所有者を検査する（未ログイン・他人の受付番号のどちらでも中身を読ませない）。
      const config = createSessionRuntimeConfig(bindings);
      const profile = resolveCookieProfile(config.appEnvironment, request.url);
      const resolution = await resolvePrincipal(request, config, profile, dependencies);
      if ('response' in resolution) return resolution.response;
      const principal = resolution.principal;

      const rawBody = await readAuthJsonObject(request);
      const ticketStore = dependencies.createTicketStore(config.storeCredential, request.signal);
      const messageStore = dependencies.createMessageStore(config.storeCredential, request.signal);

      if (matched === 'thread') {
        const input = parseSupportTicketThreadRequest(rawBody);
        if (!input) throw new AuthRequestError('AUTH_BODY_INVALID', 400);
        const lookup = await ticketStore.findTicketIdByReceipt(principal.accountId, input.receiptId);
        if (lookup.state === 'not_found') return ticketNotFound();
        const result = await messageStore.listMessages(lookup.ticketId);
        if (result.state === 'not_found') return ticketNotFound();
        const response: SupportMessageListResponse = {
          type: 'supportMessageList',
          messages: result.messages.map((message) => ({
            messageId: message.messageId,
            sender: message.sender,
            body: message.body,
            createdAtEpochMs: Date.parse(message.createdAt),
          })),
        };
        return supportJson(response, 200);
      }

      const input = parseSupportTicketPlayerReplyInput(rawBody);
      if (!input) throw new AuthRequestError('AUTH_BODY_INVALID', 400);
      const lookup = await ticketStore.findTicketIdByReceipt(principal.accountId, input.receiptId);
      if (lookup.state === 'not_found') return ticketNotFound();
      const posted = await messageStore.postMessage(lookup.ticketId, 'player', input.body);
      if (posted.state === 'not_found') return ticketNotFound();
      return supportJson(
        {
          messageId: posted.message.messageId,
          sender: posted.message.sender,
          body: posted.message.body,
          createdAtEpochMs: Date.parse(posted.message.createdAt),
        },
        200,
      );
    } catch (error) {
      if (error instanceof AuthRequestError) {
        return supportJson({ error: error.code }, error.status);
      }
      if (error instanceof SessionRuntimeConfigError) return unavailable();
      if (error instanceof SupportTicketStoreError) return unavailable();
      if (error instanceof SupportMessageStoreError) return unavailable();
      return unavailable();
    }
  };
}

export const handleSupportAccessRequest = createSupportAccessRequestHandler();
