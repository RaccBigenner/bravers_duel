import { parseServiceStatusResponse, parseServiceStatusUpdateInput } from '@bravers/protocol';
import {
  createSessionRequestPolicy,
  SessionRuntimeConfigError,
  type SessionRuntimeBindings,
} from '../auth/sessionRuntimeConfig';
import {
  serviceStatusCoordinatorStub,
  type ServiceStatusBindings,
  type ServiceStatusCoordinatorPort,
} from '../status/serviceStatusDurableObject';
import {
  AuthRequestError,
  readAuthJsonObject,
  validateSafeAuthRequest,
  validateUnsafeAuthRequest,
} from './authRequest';

/**
 * OLG-407: 障害/混雑/メンテナンス/機能停止の状態表示のHTTP入口。
 *
 * `GET /status`はログイン画面より手前・通信障害時にも表示できる必要があるため、
 * 他controllerと違いSupabaseセッション（`createSessionRuntimeConfig`）には依存しない
 * （`createSessionRequestPolicy`だけを使い、APP_ENV/APP_ORIGINのみ検証する）。認証基盤自体が
 * 落ちていてもサービス状態は読めるようにする設計上の意図。
 *
 * `POST /status/admin`は運用者専用の書き込み。session cookieではなく`SERVICE_STATUS_ADMIN_TOKEN`
 * (secret)との一致だけを見る固定bearer token方式。管理画面/認証基盤を新たに作らない縮小範囲の
 * 判断（`serviceStatusDurableObject.ts`のコメント参照）。token未設定の環境では常に拒否する
 * （fail closed。本番投入にはracc側で`wrangler secret put`が必要）。
 */

const STATUS_PATH = '/status';
const STATUS_ADMIN_PATH = '/status/admin';

export interface ServiceStatusAccessBindings extends SessionRuntimeBindings, ServiceStatusBindings {
  SERVICE_STATUS_ADMIN_TOKEN?: unknown;
}

export interface ServiceStatusAccessDependencies {
  statusStub(bindings: ServiceStatusAccessBindings): ServiceStatusCoordinatorPort;
}

const DEFAULT_DEPENDENCIES = Object.freeze({
  statusStub: (bindings) => serviceStatusCoordinatorStub(bindings),
} satisfies ServiceStatusAccessDependencies);

function responseHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  headers.set('Cache-Control', 'no-store');
  headers.set('Pragma', 'no-cache');
  headers.set('X-Content-Type-Options', 'nosniff');
  return headers;
}

function statusJson(body: unknown, status: number, init?: HeadersInit): Response {
  const headers = responseHeaders(init);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), { status, headers });
}

function unavailable(): Response {
  return statusJson({ error: 'SERVICE_STATUS_ACCESS_UNAVAILABLE' }, 503);
}

function adminUnavailable(): Response {
  return statusJson({ error: 'SERVICE_STATUS_ADMIN_UNAVAILABLE' }, 503);
}

function adminTokenInvalid(): Response {
  return statusJson({ error: 'SERVICE_STATUS_ADMIN_TOKEN_INVALID' }, 403);
}

/** 定数時間比較（早期returnによる長さ・内容のtiming leakを避ける）。真の暗号鍵ではないため
 * Node固有APIには依存せず、固定長で両辺を舐める素朴な実装で十分とする。 */
function timingSafeEqualUtf8(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  const length = Math.max(left.length, right.length, 32);
  let diff = left.length ^ right.length;
  for (let index = 0; index < length; index += 1) {
    diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return diff === 0;
}

type AdminTokenCheck = 'ok' | 'unavailable' | 'invalid';

function checkAdminToken(request: Request, bindings: ServiceStatusAccessBindings): AdminTokenCheck {
  const configured = bindings.SERVICE_STATUS_ADMIN_TOKEN;
  if (typeof configured !== 'string' || configured.length === 0) return 'unavailable';
  const header = request.headers.get('Authorization') ?? '';
  const match = /^Bearer (.+)$/.exec(header);
  if (!match || !timingSafeEqualUtf8(match[1], configured)) return 'invalid';
  return 'ok';
}

function route(pathname: string): { kind: 'read' } | { kind: 'write' } | null {
  if (pathname === STATUS_PATH) return { kind: 'read' };
  if (pathname === STATUS_ADMIN_PATH) return { kind: 'write' };
  return null;
}

export function createServiceStatusAccessRequestHandler(
  dependencies: ServiceStatusAccessDependencies = DEFAULT_DEPENDENCIES,
): (request: Request, bindings: ServiceStatusAccessBindings) => Promise<Response | null> {
  return async (request, bindings) => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return null;
    }
    const matched = route(url.pathname);
    if (!matched) return null;

    try {
      const policy = createSessionRequestPolicy(bindings);
      const stub = dependencies.statusStub(bindings);

      if (matched.kind === 'read') {
        if (request.method !== 'GET') {
          return statusJson({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'GET' });
        }
        validateSafeAuthRequest(request, policy.appOrigin);
        const result = await stub.get();
        const parsed = parseServiceStatusResponse(result);
        return parsed ? statusJson(parsed, 200) : unavailable();
      }

      if (request.method !== 'POST') {
        return statusJson({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'POST' });
      }
      validateUnsafeAuthRequest(request, policy.appOrigin);
      const tokenCheck = checkAdminToken(request, bindings);
      if (tokenCheck === 'unavailable') return adminUnavailable();
      if (tokenCheck === 'invalid') return adminTokenInvalid();
      const body = await readAuthJsonObject(request);
      const input = parseServiceStatusUpdateInput(body);
      if (!input) throw new AuthRequestError('AUTH_BODY_INVALID', 400);
      const result = await stub.set(input);
      const parsed = parseServiceStatusResponse(result);
      return parsed ? statusJson(parsed, 200) : unavailable();
    } catch (error) {
      if (error instanceof AuthRequestError) {
        return statusJson({ error: error.code }, error.status);
      }
      if (error instanceof SessionRuntimeConfigError) return unavailable();
      return unavailable();
    }
  };
}

export const handleServiceStatusAccessRequest = createServiceStatusAccessRequestHandler();
