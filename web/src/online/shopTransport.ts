/**
 * OLG-205: 注文再送・開封復帰(冪等性・中断からの再開)。
 *
 * server/src/http/shopController.ts(POST /me/starter/purchase・POST /me/booster/open)は
 * Idempotency-Keyヘッダーを必須とし、同じキーの再送を必ず同じ結果へ収束させる
 * (server/src/ledger/starterPurchase.ts・boosterIssuance.tsのcompare-and-set+replay)。
 * ここが担うのはクライアント側の残り半分:
 *
 * 1. 送信の直前にShopOrderStorageへ{kind, idempotencyKey, ...}を書く(この時点ではまだ送っていない)
 * 2. fetchする。成功、またはユーザーの操作でしか解決しない終端の業務エラー
 *    (残高不足・starter未検出・未公開・セッション切れ)なら台帳を消して結果/エラーを返す
 * 3. 通信自体が失敗した(timeout/network error/一時的な5xx/BOOSTER_ORDER_CONTENDED)場合は
 *    台帳を残したまま例外を投げる。呼び出し側が再試行すると、同じ注文をresumePendingOrder()で
 *    再送する(新しいIdempotency-Keyは発行しない)
 * 4. 画面起動時にhasPendingOrder()で前回中断した注文が無いか確認し、あれば
 *    resumePendingOrder()で先に片付けてから通常の画面を出す想定
 *
 * matchTransport.ts・collectionTransport.tsと同じ流儀(依存性注入・レスポンスサイズ上限・
 * エラー種別への分類)に揃える。
 */
import { ShopOrderStorage, type PendingShopOrder, type ShopOrderStorageLike } from './shopOrderStorage';

export const SHOP_CLIENT_HEADER = 'X-Bravers-Duel-Client';
export const SHOP_CLIENT_HEADER_VALUE = 'web-v1';
const MAX_SHOP_RESPONSE_BYTES = 64 * 1024;
const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';

export type ShopOrderResult =
  | { kind: 'starter-purchase'; starterId: string; instanceIds: string[]; balanceAfter: number }
  | {
      kind: 'booster-open';
      pityState: 'NORMAL' | 'PITY';
      printingIds: string[];
      instanceIds: string[];
      balanceAfter: number;
    };

export type ShopTransportErrorKind =
  | 'session'
  | 'not_found'
  | 'not_released'
  | 'insufficient_balance'
  | 'contended'
  | 'temporary'
  | 'protocol';

export class ShopTransportError extends Error {
  constructor(
    public readonly kind: ShopTransportErrorKind,
    public readonly status: number | null = null,
    /** insufficient_balanceの時、現在のBP残高 */
    public readonly balance: number | null = null,
  ) {
    super(`SHOP_TRANSPORT_${kind.toUpperCase()}`);
    this.name = 'ShopTransportError';
  }
}

export interface ShopTransportDependencies {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  storage: ShopOrderStorageLike | null;
  /** テスト向け差し替え。省略時はcrypto.randomUUID() */
  createIdempotencyKey?: () => string;
}

function requestHeaders(idempotencyKey: string): Headers {
  const headers = new Headers({
    [SHOP_CLIENT_HEADER]: SHOP_CLIENT_HEADER_VALUE,
    'Content-Type': 'application/json',
  });
  headers.set(IDEMPOTENCY_KEY_HEADER, idempotencyKey);
  return headers;
}

function defaultCreateIdempotencyKey(): string {
  return crypto.randomUUID();
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const declared = response.headers.get('Content-Length');
  if (
    declared !== null &&
    (!/^\d+$/.test(declared) || Number(declared) > MAX_SHOP_RESPONSE_BYTES)
  ) {
    throw new ShopTransportError('protocol', response.status);
  }
  if (!response.body) throw new ShopTransportError('protocol', response.status);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_SHOP_RESPONSE_BYTES) {
        await reader.cancel();
        throw new ShopTransportError('protocol', response.status);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof ShopTransportError) throw error;
    throw new ShopTransportError('temporary', response.status);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new ShopTransportError('protocol', response.status);
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function parseStarterPurchaseResult(
  body: unknown,
): { starterId: string; instanceIds: string[]; balanceAfter: number } | null {
  if (typeof body !== 'object' || body === null) return null;
  const v = body as Record<string, unknown>;
  if (
    typeof v.starterId !== 'string' ||
    !isStringArray(v.instanceIds) ||
    typeof v.balanceAfter !== 'number'
  ) {
    return null;
  }
  return { starterId: v.starterId, instanceIds: v.instanceIds, balanceAfter: v.balanceAfter };
}

function parseBoosterOpenResult(body: unknown): {
  pityState: 'NORMAL' | 'PITY';
  printingIds: string[];
  instanceIds: string[];
  balanceAfter: number;
} | null {
  if (typeof body !== 'object' || body === null) return null;
  const v = body as Record<string, unknown>;
  if (
    (v.pityState !== 'NORMAL' && v.pityState !== 'PITY') ||
    !isStringArray(v.printingIds) ||
    !isStringArray(v.instanceIds) ||
    typeof v.balanceAfter !== 'number'
  ) {
    return null;
  }
  return {
    pityState: v.pityState,
    printingIds: v.printingIds,
    instanceIds: v.instanceIds,
    balanceAfter: v.balanceAfter,
  };
}

/** 終端の業務エラー(取り直しても結果は変わらないので台帳を消してよい)ならエラーを投げる */
function classifyTerminalFailure(status: number, body: unknown): ShopTransportError | null {
  const errorCode =
    typeof body === 'object' && body !== null ? (body as Record<string, unknown>).error : undefined;
  if (status === 401) return new ShopTransportError('session', status);
  if (status === 404) return new ShopTransportError('not_found', status);
  if (status === 403) return new ShopTransportError('not_released', status);
  if (status === 409 && errorCode === 'BP_INSUFFICIENT_BALANCE') {
    const balance =
      typeof (body as Record<string, unknown>).balance === 'number'
        ? ((body as Record<string, unknown>).balance as number)
        : null;
    return new ShopTransportError('insufficient_balance', status, balance);
  }
  return null;
}

/** 取り直せば先へ進める可能性がある一時的な失敗(台帳を残し、呼び出し側の再試行に委ねる) */
function classifyRetryableFailure(status: number, body: unknown): ShopTransportError {
  const errorCode =
    typeof body === 'object' && body !== null ? (body as Record<string, unknown>).error : undefined;
  if (status === 503 && errorCode === 'BOOSTER_ORDER_CONTENDED') {
    return new ShopTransportError('contended', status);
  }
  if (status === 502 || status === 503 || status === 504) {
    return new ShopTransportError('temporary', status);
  }
  return new ShopTransportError('protocol', status);
}

export class BrowserShopTransport {
  private readonly orders: ShopOrderStorage;

  constructor(private readonly dependencies: ShopTransportDependencies) {
    this.orders = new ShopOrderStorage(dependencies.storage);
  }

  /** 前回中断した(送信済みかもしれない)注文が残っているか */
  hasPendingOrder(): boolean {
    return this.orders.readPending() !== null;
  }

  /** 新しい追加starter購入(1200BP)を注文する */
  async purchaseStarter(starterId: string, signal?: AbortSignal): Promise<ShopOrderResult> {
    const idempotencyKey = (this.dependencies.createIdempotencyKey ?? defaultCreateIdempotencyKey)();
    const order: PendingShopOrder = { kind: 'starter-purchase', idempotencyKey, starterId };
    return this.#send(order, signal);
  }

  /** 新しいブースター開封(150BP)を注文する */
  async openBooster(signal?: AbortSignal): Promise<ShopOrderResult> {
    const idempotencyKey = (this.dependencies.createIdempotencyKey ?? defaultCreateIdempotencyKey)();
    const order: PendingShopOrder = { kind: 'booster-open', idempotencyKey };
    return this.#send(order, signal);
  }

  /**
   * 前回中断した注文を、同じIdempotency-Keyのまま再送する。
   * 前回中断した注文が無ければnullを返す(呼び出し側は通常の画面を出せばよい)。
   */
  async resumePendingOrder(signal?: AbortSignal): Promise<ShopOrderResult | null> {
    const pending = this.orders.readPending();
    if (!pending) return null;
    return this.#send(pending, signal);
  }

  async #send(order: PendingShopOrder, signal?: AbortSignal): Promise<ShopOrderResult> {
    // 送信の直前に書く: ここでプロセスが落ちても、次回はこのidempotencyKeyで再送できる。
    this.orders.writePending(order);

    const path = order.kind === 'starter-purchase' ? '/me/starter/purchase' : '/me/booster/open';
    const body = order.kind === 'starter-purchase' ? { starterId: order.starterId } : {};

    let response: Response;
    try {
      response = await this.dependencies.fetch(path, {
        method: 'POST',
        headers: requestHeaders(order.idempotencyKey),
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      // 通信そのものが失敗: 送ったのか届いたのか分からない。台帳は残し、再送に委ねる。
      if (error instanceof ShopTransportError) throw error;
      throw new ShopTransportError('temporary');
    }

    if (response.status !== 201) {
      const parsedBody = await readBoundedJson(response).catch(() => null);
      const terminal = classifyTerminalFailure(response.status, parsedBody);
      if (terminal) {
        this.orders.clearPending(order);
        throw terminal;
      }
      // 一時的な失敗。台帳は残したまま投げる(呼び出し側がresumePendingOrder()で再送できる)。
      throw classifyRetryableFailure(response.status, parsedBody);
    }

    const parsedBody = await readBoundedJson(response);
    if (order.kind === 'starter-purchase') {
      const parsed = parseStarterPurchaseResult(parsedBody);
      if (!parsed) throw new ShopTransportError('protocol', response.status);
      this.orders.clearPending(order);
      return { kind: 'starter-purchase', ...parsed };
    }
    const parsed = parseBoosterOpenResult(parsedBody);
    if (!parsed) throw new ShopTransportError('protocol', response.status);
    this.orders.clearPending(order);
    return { kind: 'booster-open', ...parsed };
  }
}

export function createBrowserShopTransport(): BrowserShopTransport {
  let storage: ShopOrderStorageLike | null = null;
  try {
    storage = window.localStorage;
  } catch {
    storage = null; // private modeやstorage無効環境では復帰を諦め、単発の注文としてのみ動く
  }
  return new BrowserShopTransport({ fetch: window.fetch.bind(window), storage });
}
