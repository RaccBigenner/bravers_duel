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
    }
  | { kind: 'npc-market-buy'; instanceId: string; priceBp: number; balanceAfter: number }
  | { kind: 'npc-buyback-sell'; instanceId: string; priceBp: number; balanceAfter: number };

export type ShopTransportErrorKind =
  | 'session'
  | 'not_found'
  | 'not_released'
  | 'insufficient_balance'
  | 'contended'
  | 'temporary'
  | 'protocol'
  /** OLG-211: NPC在庫が無い(購入試行時) */
  | 'no_stock'
  /** OLG-211: 売却できる個体を所持していない(売却試行時) */
  | 'no_sellable_instance'
  /** OLG-211: 同一Oracleの直近上限(購入7日5個体/売却当日上限)に達した */
  | 'oracle_cap_exceeded'
  /** OLG-211: 1日あたりの上限(自分または全体)に達した */
  | 'daily_cap_exceeded';

export class ShopTransportError extends Error {
  constructor(
    public readonly kind: ShopTransportErrorKind,
    public readonly status: number | null = null,
    /** insufficient_balanceの時は残高、上限系の時はremainingBp/soldToday/boughtRecentlyなど付随する数値 */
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

function parseNpcCardOrderResult(
  body: unknown,
): { instanceId: string; priceBp: number; balanceAfter: number } | null {
  if (typeof body !== 'object' || body === null) return null;
  const v = body as Record<string, unknown>;
  if (
    typeof v.instanceId !== 'string' ||
    typeof v.priceBp !== 'number' ||
    typeof v.balanceAfter !== 'number'
  ) {
    return null;
  }
  return { instanceId: v.instanceId, priceBp: v.priceBp, balanceAfter: v.balanceAfter };
}

function numberField(body: unknown, field: string): number | null {
  if (typeof body !== 'object' || body === null) return null;
  const value = (body as Record<string, unknown>)[field];
  return typeof value === 'number' ? value : null;
}

/** 終端の業務エラー(取り直しても結果は変わらないので台帳を消してよい)ならエラーを投げる */
function classifyTerminalFailure(
  status: number,
  body: unknown,
  kind: PendingShopOrder['kind'],
): ShopTransportError | null {
  const errorCode =
    typeof body === 'object' && body !== null ? (body as Record<string, unknown>).error : undefined;
  if (status === 401) return new ShopTransportError('session', status);
  if (status === 404) return new ShopTransportError('not_found', status);
  if (status === 403) return new ShopTransportError('not_released', status);
  if (status === 409 && errorCode === 'BP_INSUFFICIENT_BALANCE') {
    return new ShopTransportError('insufficient_balance', status, numberField(body, 'balance'));
  }
  if (kind === 'npc-market-buy') {
    if (status === 409 && errorCode === 'NPC_MARKET_NO_STOCK') {
      return new ShopTransportError('no_stock', status);
    }
    if (status === 409 && errorCode === 'NPC_MARKET_ACCOUNT_ORACLE_PURCHASE_CAP_EXCEEDED') {
      return new ShopTransportError('oracle_cap_exceeded', status, numberField(body, 'boughtRecently'));
    }
  }
  if (kind === 'npc-buyback-sell') {
    if (status === 409 && errorCode === 'NPC_BUYBACK_NO_SELLABLE_INSTANCE') {
      return new ShopTransportError('no_sellable_instance', status);
    }
    if (status === 409 && errorCode === 'NPC_BUYBACK_ACCOUNT_DAILY_CAP_EXCEEDED') {
      return new ShopTransportError('daily_cap_exceeded', status, numberField(body, 'remainingBp'));
    }
    if (status === 409 && errorCode === 'NPC_BUYBACK_ACCOUNT_ORACLE_CAP_EXCEEDED') {
      return new ShopTransportError('oracle_cap_exceeded', status, numberField(body, 'soldToday'));
    }
    if (status === 409 && errorCode === 'NPC_BUYBACK_GLOBAL_DAILY_CAP_EXCEEDED') {
      return new ShopTransportError('daily_cap_exceeded', status);
    }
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

  /** NPCシングル市場から指定printingIdを1枚固定価格で購入する(OLG-211) */
  async buyCard(printingId: string, signal?: AbortSignal): Promise<ShopOrderResult> {
    const idempotencyKey = (this.dependencies.createIdempotencyKey ?? defaultCreateIdempotencyKey)();
    const order: PendingShopOrder = { kind: 'npc-market-buy', idempotencyKey, printingId };
    return this.#send(order, signal);
  }

  /** 所持している指定printingIdの個体を1枚NPCへ固定価格で売却する(OLG-211) */
  async sellCard(printingId: string, signal?: AbortSignal): Promise<ShopOrderResult> {
    const idempotencyKey = (this.dependencies.createIdempotencyKey ?? defaultCreateIdempotencyKey)();
    const order: PendingShopOrder = { kind: 'npc-buyback-sell', idempotencyKey, printingId };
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

    const path = {
      'starter-purchase': '/me/starter/purchase',
      'booster-open': '/me/booster/open',
      'npc-market-buy': '/me/cards/buy',
      'npc-buyback-sell': '/me/cards/sell',
    }[order.kind];
    const body =
      order.kind === 'starter-purchase'
        ? { starterId: order.starterId }
        : order.kind === 'npc-market-buy' || order.kind === 'npc-buyback-sell'
          ? { printingId: order.printingId }
          : {};
    // server/src/http/shopController.ts: starter購入/ブースター開封は201(新規発行)、
    // NPC市場の購入/売却は既存個体の移転なので200(処理成功)を返す。
    const successStatus = order.kind === 'starter-purchase' || order.kind === 'booster-open' ? 201 : 200;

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

    if (response.status !== successStatus) {
      const parsedBody = await readBoundedJson(response).catch(() => null);
      const terminal = classifyTerminalFailure(response.status, parsedBody, order.kind);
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
    if (order.kind === 'booster-open') {
      const parsed = parseBoosterOpenResult(parsedBody);
      if (!parsed) throw new ShopTransportError('protocol', response.status);
      this.orders.clearPending(order);
      return { kind: 'booster-open', ...parsed };
    }
    const parsed = parseNpcCardOrderResult(parsedBody);
    if (!parsed) throw new ShopTransportError('protocol', response.status);
    this.orders.clearPending(order);
    return { kind: order.kind, ...parsed };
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
