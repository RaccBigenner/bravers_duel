/**
 * OLG-209残り: SYSTEM_SEED(初期安全在庫の運営投入)batchを、運営が明示的に実行するためのHTTP入口。
 *
 * `POST /admin/npc-stock/seed`はracc(運営)専用の書き込み。serviceStatusAccessController.tsの
 * `POST /status/admin`と同じ設計判断を踏襲する: 新しい管理画面/認証基盤は作らず、
 * 固定bearer token(`NPC_SYSTEM_SEED_ADMIN_TOKEN`, secret)との一致だけを見る。
 * token未設定の環境では常に拒否する(fail closed。本番投入にはracc側で`wrangler secret put`が必要)。
 *
 * hardCapPerWindow/alreadyIssuedInWindowの実際の数値は呼び出し側(このrequestのbody)が渡す。
 * engine/src/npcBuyback.tsのplanSystemSeedBatchがこの2値を検査するだけで、コード側に
 * 固定の上限値は持たない(docs/ONLINE_IMPLEMENTATION_BACKLOG.md OLG-209節: 具体的な数値は
 * 引き続きracc決定事項として残っている。このrouteは「誰が呼べるか」の配線だけを行う)。
 */
import {
  createSessionRuntimeConfig,
  SessionRuntimeConfigError,
  type SessionRuntimeBindings,
} from '../auth/sessionRuntimeConfig';
import type { SessionStoreCredential } from '../auth/supabaseSessionStore';
import {
  OwnershipBpLedgerError,
  SupabaseOwnershipBpLedgerStore,
  type OwnershipBpLedgerStore,
} from '../ledger/ownershipBpLedgerStore';
import { runSystemSeedBatch } from '../ledger/npcStockOps';
import {
  AuthRequestError,
  hasOnlyObjectKeys,
  readAuthJsonObject,
  validateUnsafeAuthRequest,
} from './authRequest';

const SEED_PATH = '/admin/npc-stock/seed';
const BATCH_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const PRINTING_ID_PATTERN = /^[1-9][0-9]*-[A-Z][0-9]{3}-[A-Z]{1,3}$/;
const REASON_MAX_LENGTH = 1000;
const APPROVED_BY_MAX_LENGTH = 128;
const SEED_BODY_KEYS = [
  'batchId',
  'printingId',
  'quantity',
  'reason',
  'approvedBy',
  'alreadyIssuedInWindow',
  'hardCapPerWindow',
] as const;

export interface NpcStockAdminBindings extends SessionRuntimeBindings {
  NPC_SYSTEM_SEED_ADMIN_TOKEN?: unknown;
}

export interface NpcStockAdminDependencies {
  createLedgerStore(
    credential: SessionStoreCredential,
    signal: AbortSignal,
  ): OwnershipBpLedgerStore;
}

const DEFAULT_DEPENDENCIES = Object.freeze({
  createLedgerStore: (credential, signal) =>
    new SupabaseOwnershipBpLedgerStore(credential, { signal, timeoutMs: 10_000 }),
} satisfies NpcStockAdminDependencies);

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
  return adminJson({ error: 'NPC_STOCK_ADMIN_UNAVAILABLE' }, 503);
}

/** serviceStatusAccessController.tsのtimingSafeEqualUtf8と同じ素朴な定数時間比較。 */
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

function checkAdminToken(request: Request, bindings: NpcStockAdminBindings): AdminTokenCheck {
  const configured = bindings.NPC_SYSTEM_SEED_ADMIN_TOKEN;
  if (typeof configured !== 'string' || configured.length === 0) return 'unavailable';
  const header = request.headers.get('Authorization') ?? '';
  const match = /^Bearer (.+)$/.exec(header);
  if (!match || !timingSafeEqualUtf8(match[1], configured)) return 'invalid';
  return 'ok';
}

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function boundedText(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.trim().length >= 1 && value.length <= max
    ? value
    : null;
}

interface SeedRequestBody {
  batchId: string;
  printingId: string;
  quantity: number;
  reason: string;
  approvedBy: string;
  alreadyIssuedInWindow: number;
  hardCapPerWindow: number;
}

function parseSeedBody(body: Record<string, unknown>): SeedRequestBody {
  if (!hasOnlyObjectKeys(body, SEED_BODY_KEYS)) {
    throw new AuthRequestError('AUTH_BODY_INVALID', 400);
  }
  const batchId = typeof body.batchId === 'string' && BATCH_ID_PATTERN.test(body.batchId)
    ? body.batchId
    : null;
  const printingId =
    typeof body.printingId === 'string' && PRINTING_ID_PATTERN.test(body.printingId)
      ? body.printingId
      : null;
  const quantity = positiveInteger(body.quantity);
  const reason = boundedText(body.reason, REASON_MAX_LENGTH);
  const approvedBy = boundedText(body.approvedBy, APPROVED_BY_MAX_LENGTH);
  const alreadyIssuedInWindow = nonNegativeInteger(body.alreadyIssuedInWindow);
  const hardCapPerWindow = positiveInteger(body.hardCapPerWindow);
  if (
    batchId === null ||
    printingId === null ||
    quantity === null ||
    reason === null ||
    approvedBy === null ||
    alreadyIssuedInWindow === null ||
    hardCapPerWindow === null
  ) {
    throw new AuthRequestError('AUTH_BODY_INVALID', 400);
  }
  return { batchId, printingId, quantity, reason, approvedBy, alreadyIssuedInWindow, hardCapPerWindow };
}

export function createNpcStockAdminRequestHandler(
  dependencies: NpcStockAdminDependencies = DEFAULT_DEPENDENCIES,
): (request: Request, bindings: NpcStockAdminBindings) => Promise<Response | null> {
  return async (request, bindings) => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return null;
    }
    if (url.pathname !== SEED_PATH) return null;
    if (request.method !== 'POST') {
      return adminJson({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'POST' });
    }

    try {
      const config = createSessionRuntimeConfig(bindings);
      validateUnsafeAuthRequest(request, config.appOrigin);
      const tokenCheck = checkAdminToken(request, bindings);
      if (tokenCheck === 'unavailable') return unavailable();
      if (tokenCheck === 'invalid') return adminJson({ error: 'NPC_STOCK_ADMIN_TOKEN_INVALID' }, 403);

      const body = await readAuthJsonObject(request);
      const input = parseSeedBody(body);
      const ledgerStore = dependencies.createLedgerStore(config.storeCredential, request.signal);
      const outcome = await runSystemSeedBatch(ledgerStore, input);

      if (outcome.outcome === 'rejected') {
        return adminJson(
          { error: `SYSTEM_SEED_${outcome.reason}`, remaining: outcome.remaining ?? null },
          409,
        );
      }
      return adminJson(
        { outcome: 'seeded', instanceIds: outcome.instanceIds, auditId: outcome.auditId },
        200,
      );
    } catch (error) {
      if (error instanceof AuthRequestError) {
        return adminJson({ error: error.code }, error.status);
      }
      if (error instanceof SessionRuntimeConfigError) return unavailable();
      if (error instanceof OwnershipBpLedgerError) return unavailable();
      return unavailable();
    }
  };
}

export const handleNpcStockAdminRequest = createNpcStockAdminRequestHandler();
