import {
  parseSupportTicketAdminListInput,
  parseSupportTicketAdminStatusUpdateInput,
  type SupportTicketAdminListResponse,
} from '@bravers/protocol';
import {
  createSessionRequestPolicy,
  createSessionRuntimeConfig,
  SessionRuntimeConfigError,
  type SessionRuntimeBindings,
} from '../auth/sessionRuntimeConfig';
import type { SessionStoreCredential } from '../auth/supabaseSessionStore';
import { checkAdminBearerToken } from './adminBearerToken';
import {
  SupabaseSupportTicketStore,
  SupportTicketStoreError,
  type SupportTicketStore,
} from '../support/supportTicketStore';
import {
  AuthRequestError,
  readAuthJsonObject,
  validateUnsafeAuthRequest,
} from './authRequest';

/**
 * OLG-406 残り: 問い合わせ・意見の管理画面キュー(一覧・状態遷移)。
 * 設計: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 249行 3.5「プレイヤー通報とは別キューにし、
 * 管理画面で状態と対応履歴を管理する」。
 *
 * `supportAccessController.ts`(プレイヤー送信側)とは異なりセッションcookieを使わず、
 * `serviceStatusAccessController.ts`(OLG-407)と同じ固定bearer token方式
 * (`SUPPORT_TICKET_ADMIN_TOKEN`)だけを見る。管理画面/管理者ロールを新たに作らない縮小範囲の判断。
 * token未設定の環境では常に拒否する(fail closed。本番投入にはracc側で`wrangler secret put`が必要)。
 *
 * 一覧・状態遷移のどちらも書き込み系と同じPOST JSON bodyに揃える(理由は
 * `parseSupportTicketAdminListInput`のコメント参照: GET+query stringはfetch-metadata方針で拒否される)。
 * Web UI配線はさらに別増分(このcontrollerはAPI入口のみ)。
 */

const LIST_PATH = '/support/admin/tickets/list';
const STATUS_PATH = '/support/admin/tickets/status';

export interface SupportAdminAccessBindings extends SessionRuntimeBindings {
  SUPPORT_TICKET_ADMIN_TOKEN?: unknown;
}

export interface SupportAdminAccessDependencies {
  createTicketStore(credential: SessionStoreCredential, signal: AbortSignal): SupportTicketStore;
}

const DEFAULT_DEPENDENCIES = Object.freeze({
  createTicketStore: (credential, signal) =>
    new SupabaseSupportTicketStore(credential, { signal, timeoutMs: 7_000 }),
} satisfies SupportAdminAccessDependencies);

function responseHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  headers.set('Cache-Control', 'no-store');
  headers.set('Pragma', 'no-cache');
  headers.set('X-Content-Type-Options', 'nosniff');
  return headers;
}

function adminJson(body: unknown, status: number, init?: HeadersInit): Response {
  const headers = responseHeaders(init);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), { status, headers });
}

function unavailable(): Response {
  return adminJson({ error: 'SUPPORT_ADMIN_ACCESS_UNAVAILABLE' }, 503);
}

function adminUnavailable(): Response {
  return adminJson({ error: 'SUPPORT_TICKET_ADMIN_UNAVAILABLE' }, 503);
}

function adminTokenInvalid(): Response {
  return adminJson({ error: 'SUPPORT_TICKET_ADMIN_TOKEN_INVALID' }, 403);
}

function route(pathname: string): { kind: 'list' } | { kind: 'status' } | null {
  if (pathname === LIST_PATH) return { kind: 'list' };
  if (pathname === STATUS_PATH) return { kind: 'status' };
  return null;
}

export function createSupportAdminAccessRequestHandler(
  dependencies: SupportAdminAccessDependencies = DEFAULT_DEPENDENCIES,
): (request: Request, bindings: SupportAdminAccessBindings) => Promise<Response | null> {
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
      return adminJson({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'POST' });
    }

    try {
      const policy = createSessionRequestPolicy(bindings);
      validateUnsafeAuthRequest(request, policy.appOrigin);
      const tokenCheck = checkAdminBearerToken(request, bindings.SUPPORT_TICKET_ADMIN_TOKEN);
      if (tokenCheck === 'unavailable') return adminUnavailable();
      if (tokenCheck === 'invalid') return adminTokenInvalid();

      const body = await readAuthJsonObject(request);
      const config = createSessionRuntimeConfig(bindings);
      const ticketStore = dependencies.createTicketStore(config.storeCredential, request.signal);

      if (matched.kind === 'list') {
        const input = parseSupportTicketAdminListInput(body);
        if (!input) throw new AuthRequestError('AUTH_BODY_INVALID', 400);
        const tickets = await ticketStore.listTickets({
          status: input.status,
          beforeIsoTimestamp: input.beforeEpochMs === null ? null : new Date(input.beforeEpochMs).toISOString(),
          limit: input.limit,
        });
        const response: SupportTicketAdminListResponse = {
          type: 'supportTicketAdminList',
          tickets: tickets.map((ticket) => ({
            ticketId: ticket.ticketId,
            receiptId: ticket.receiptId,
            category: ticket.category,
            kind: ticket.kind,
            status: ticket.status,
            body: ticket.body,
            submittedAtEpochMs: Date.parse(ticket.submittedAt),
          })) as SupportTicketAdminListResponse['tickets'],
        };
        return adminJson(response, 200);
      }

      const input = parseSupportTicketAdminStatusUpdateInput(body);
      if (!input) throw new AuthRequestError('AUTH_BODY_INVALID', 400);
      const result = await ticketStore.updateTicketStatus(input.ticketId, input.status, input.note);
      if (result.state === 'not_found') {
        return adminJson({ error: 'SUPPORT_TICKET_NOT_FOUND' }, 404);
      }
      return adminJson({ ticketId: result.ticketId, status: result.status }, 200);
    } catch (error) {
      if (error instanceof AuthRequestError) {
        return adminJson({ error: error.code }, error.status);
      }
      if (error instanceof SessionRuntimeConfigError) return unavailable();
      if (error instanceof SupportTicketStoreError) return unavailable();
      return unavailable();
    }
  };
}

export const handleSupportAdminAccessRequest = createSupportAdminAccessRequestHandler();
