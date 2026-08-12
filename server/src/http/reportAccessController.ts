/**
 * OLG-502: 通報（POST /chat/report）の送信〜受付番号表示。
 * 設計: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 200行 3.4「通報」。
 * `queueAccessController.ts`/`supportAccessController.ts`(OLG-406)と同じ形
 * （session cookie必須・exact validators・fail-closed・dependency injection）に揃える。
 *
 * 対象メッセージ・前後文脈の送信者(senderId)・投稿時刻(postedAtIso)は、`@bravers/protocol`の
 * `ReportSubmissionInput`が明示的にclient入力から除外している(「時刻・送信者・通報者は
 * DB/認証側が確定するため request側には含めない」、protocol/src/index.tsのコメント参照)。
 * 本来はCHチャット本体のメッセージログ(chat_message、OLG-501)から引く想定だが、そのテーブル
 * 自体がG5ゲート([[g5-community-release-blocked]])未達のため未着手。ここでは`ChatMessageLookup`
 * という最小interfaceだけ定義し、実装が無い間は常に見つからない扱い（`TARGET_MESSAGE_NOT_FOUND`）
 * としてfail closedにする（chat_messageができ次第、このinterfaceを満たす実装を差し込むだけで済む）。
 *
 * chat_report テーブル自体の永続化もG5ゲート未達のため、`ReportSubmissionStore`は
 * `InMemoryReportSubmissionStore`（単一Worker isolateのメモリ上）を既定値にする
 * （`reportSubmissionLogic.ts`のコメント参照。プロセス再起動で消える点は既知の制約）。
 */

import {
  parseReportSubmissionInput,
  validateReportSubmission,
  type ReportSubmissionTargetMessage,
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
import { buildReportEvidenceSnapshot, type ReportEvidenceMessage } from '../moderation/reportEvidenceSnapshot';
import {
  InMemoryReportSubmissionStore,
  buildReportSubmissionResponse,
  submitReportWithReceiptRetry,
  type ReportSubmissionStore,
} from '../moderation/reportSubmissionLogic';
import { AuthRequestError, readAuthJsonObject, validateUnsafeAuthRequest } from './authRequest';

const SUBMIT_PATH = '/chat/report';

export interface ResolvedChatMessage {
  readonly senderId: string;
  readonly postedAtIso: string;
}

/** chat_message(OLG-501)ができ次第Supabase版に差し替える読み取り専用の入口。 */
export interface ChatMessageLookup {
  findMessage(channel: string, messageId: string): Promise<ResolvedChatMessage | null>;
}

/** chat_messageテーブル未着手の間の既定実装。常に見つからない扱いにしfail closedにする。 */
class UnavailableChatMessageLookup implements ChatMessageLookup {
  async findMessage(): Promise<ResolvedChatMessage | null> {
    return null;
  }
}

export interface ReportAccessBindings extends SessionRuntimeBindings {}

export interface ReportAccessDependencies {
  createStore(credential: SessionStoreCredential, signal: AbortSignal): SessionStore;
  chatMessages: ChatMessageLookup;
  submissionStore: ReportSubmissionStore;
  randomInt(exclusiveMax: number): number;
  now(): Date;
}

/** [0, exclusiveMax)の一様乱数。剰余バイアスを避けるため棄却法を使う（`supportAccessController.ts`と同じ考え方）。 */
function secureRandomInt(exclusiveMax: number): number {
  const rejectionCeiling = 256 - (256 % exclusiveMax);
  const bytes = new Uint8Array(1);
  let value: number;
  do {
    crypto.getRandomValues(bytes);
    value = bytes[0];
  } while (value >= rejectionCeiling);
  return value % exclusiveMax;
}

const DEFAULT_DEPENDENCIES = Object.freeze({
  createStore: (credential, signal) =>
    new SupabaseSessionStore(credential, { signal, timeoutMs: 7_000 }),
  chatMessages: new UnavailableChatMessageLookup(),
  submissionStore: new InMemoryReportSubmissionStore(),
  randomInt: secureRandomInt,
  now: () => new Date(),
} satisfies ReportAccessDependencies);

function responseHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Pragma', 'no-cache');
  headers.set('X-Content-Type-Options', 'nosniff');
  return headers;
}

function reportJson(body: unknown, status: number, init?: HeadersInit): Response {
  const headers = responseHeaders(init);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), { status, headers });
}

function sessionRequired(profile?: CookieProfile, clear = false): Response {
  const headers = responseHeaders();
  if (profile && clear) {
    headers.append('Set-Cookie', clearOpaqueCookie('session', profile));
  }
  return reportJson({ error: 'SESSION_REQUIRED' }, 401, headers);
}

function integrityFailure(): Response {
  return reportJson({ error: 'SESSION_INTEGRITY_FAILURE' }, 503);
}

function unavailable(): Response {
  return reportJson({ error: 'REPORT_ACCESS_UNAVAILABLE' }, 503);
}

async function resolvePrincipal(
  request: Request,
  config: SessionRuntimeConfig,
  profile: CookieProfile,
  dependencies: ReportAccessDependencies,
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

async function resolveEvidenceMessage(
  channel: string,
  message: ReportSubmissionTargetMessage,
  chatMessages: ChatMessageLookup,
): Promise<ReportEvidenceMessage | null> {
  const resolved = await chatMessages.findMessage(channel, message.messageId);
  if (!resolved) return null;
  return {
    messageId: message.messageId,
    senderId: resolved.senderId,
    body: message.body,
    postedAtIso: resolved.postedAtIso,
  };
}

async function resolveEvidenceMessages(
  channel: string,
  messages: readonly ReportSubmissionTargetMessage[],
  chatMessages: ChatMessageLookup,
): Promise<readonly ReportEvidenceMessage[] | null> {
  const resolved: ReportEvidenceMessage[] = [];
  for (const message of messages) {
    const evidence = await resolveEvidenceMessage(channel, message, chatMessages);
    if (!evidence) return null;
    resolved.push(evidence);
  }
  return resolved;
}

export function createReportAccessRequestHandler(
  dependencies: ReportAccessDependencies = DEFAULT_DEPENDENCIES,
): (request: Request, bindings: ReportAccessBindings) => Promise<Response | null> {
  return async (request, bindings) => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return null;
    }
    if (url.pathname !== SUBMIT_PATH) return null;
    if (request.method !== 'POST') {
      return reportJson({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'POST' });
    }

    try {
      const policy = createSessionRequestPolicy(bindings);
      validateUnsafeAuthRequest(request, policy.appOrigin);
      const rawBody = await readAuthJsonObject(request);
      const parsedInput = parseReportSubmissionInput(rawBody);
      if (!parsedInput) throw new AuthRequestError('AUTH_BODY_INVALID', 400);

      const validation = validateReportSubmission(parsedInput);
      if (!validation.ok) {
        return reportJson({ error: validation.reason }, 400);
      }

      const config = createSessionRuntimeConfig(bindings);
      const profile = resolveCookieProfile(config.appEnvironment, request.url);
      const resolution = await resolvePrincipal(request, config, profile, dependencies);
      if ('response' in resolution) return resolution.response;
      const principal = resolution.principal;

      const targetMessage = await resolveEvidenceMessage(
        parsedInput.channel,
        parsedInput.targetMessage,
        dependencies.chatMessages,
      );
      const contextBefore = await resolveEvidenceMessages(
        parsedInput.channel,
        parsedInput.contextBefore,
        dependencies.chatMessages,
      );
      const contextAfter = await resolveEvidenceMessages(
        parsedInput.channel,
        parsedInput.contextAfter,
        dependencies.chatMessages,
      );
      if (!targetMessage || contextBefore === null || contextAfter === null) {
        return reportJson({ error: 'TARGET_MESSAGE_NOT_FOUND' }, 404);
      }

      const submittedAt = dependencies.now();
      const evidence = buildReportEvidenceSnapshot({
        channel: parsedInput.channel,
        reporterId: principal.accountId,
        category: parsedInput.category,
        targetMessage,
        contextBefore,
        contextAfter,
        submittedAt,
      });

      const outcome = await submitReportWithReceiptRetry(
        dependencies.submissionStore,
        { idempotencyKey: parsedInput.idempotencyKey, evidence },
        dependencies.randomInt,
        submittedAt,
      );

      if (outcome.state === 'key_conflict') {
        return reportJson({ error: 'IDEMPOTENCY_KEY_CONFLICT' }, 409);
      }
      const response = buildReportSubmissionResponse(outcome);
      if (!response) return unavailable();
      return reportJson(response, 200);
    } catch (error) {
      if (error instanceof AuthRequestError) {
        return reportJson({ error: error.code }, error.status);
      }
      if (error instanceof SessionRuntimeConfigError) return unavailable();
      return unavailable();
    }
  };
}

export const handleReportAccessRequest = createReportAccessRequestHandler();
