/**
 * OLG-205: 注文が途中で切れても結果が変わらないための、クライアント側の「送信前に書く」台帳。
 *
 * サーバー側(server/src/ledger/starterPurchase.ts・boosterIssuance.ts)は同じIdempotency-Key
 * の再送を必ず同じ結果へ収束させる(compare-and-set+replay)。ここが担うのはその手前:
 * 通信そのものが注文の途中で切れた(送信後・応答受信前にタブが閉じた/回線が落ちた)場合でも、
 * 次回に「送ったのと同じIdempotency-Key」を思い出せるようにする。
 *
 * web/src/online/recoveryStorage.ts(MatchRecoveryStorage)と同じ流儀に揃える:
 * 注入可能なstorage・厳密なフィールド検査・try/catchで例外を外へ漏らさない。
 */

const PENDING_ORDER_KEY = 'bravers-duel:pending-shop-order:v1';
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const STARTER_ID_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
// server/src/http/shopController.tsのPRINTING_ID_PATTERNと同じ形。
const PRINTING_ID_PATTERN = /^[1-9][0-9]*-[A-Z][0-9]{3}-[A-Z]{1,3}$/;

export interface ShopOrderStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type PendingShopOrder =
  | { kind: 'starter-purchase'; idempotencyKey: string; starterId: string }
  | { kind: 'booster-open'; idempotencyKey: string }
  | { kind: 'npc-market-buy'; idempotencyKey: string; printingId: string }
  | { kind: 'npc-buyback-sell'; idempotencyKey: string; printingId: string };

function exactRecord(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const actual = Object.keys(candidate);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(candidate, key));
}

function parsePendingOrder(raw: string | null): PendingShopOrder | null {
  if (raw === null || raw.length > 512) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (v.kind === 'booster-open') {
    if (!exactRecord(v, ['kind', 'idempotencyKey'])) return null;
    if (typeof v.idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(v.idempotencyKey)) {
      return null;
    }
    return { kind: 'booster-open', idempotencyKey: v.idempotencyKey };
  }
  if (v.kind === 'starter-purchase') {
    if (!exactRecord(v, ['kind', 'idempotencyKey', 'starterId'])) return null;
    if (typeof v.idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(v.idempotencyKey)) {
      return null;
    }
    if (typeof v.starterId !== 'string' || !STARTER_ID_PATTERN.test(v.starterId)) return null;
    return { kind: 'starter-purchase', idempotencyKey: v.idempotencyKey, starterId: v.starterId };
  }
  if (v.kind === 'npc-market-buy' || v.kind === 'npc-buyback-sell') {
    if (!exactRecord(v, ['kind', 'idempotencyKey', 'printingId'])) return null;
    if (typeof v.idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(v.idempotencyKey)) {
      return null;
    }
    if (typeof v.printingId !== 'string' || !PRINTING_ID_PATTERN.test(v.printingId)) return null;
    return { kind: v.kind, idempotencyKey: v.idempotencyKey, printingId: v.printingId };
  }
  return null;
}

function sameOrder(a: PendingShopOrder, b: PendingShopOrder): boolean {
  return a.kind === b.kind && a.idempotencyKey === b.idempotencyKey;
}

export class ShopOrderStorage {
  constructor(private readonly storage: ShopOrderStorageLike | null) {}

  /** 前回中断した注文があれば返す(無ければnull) */
  readPending(): PendingShopOrder | null {
    try {
      return parsePendingOrder(this.storage?.getItem(PENDING_ORDER_KEY) ?? null);
    } catch {
      return null;
    }
  }

  /** 送信の直前に呼ぶ(まだ送っていない段階で先に書く) */
  writePending(order: PendingShopOrder): void {
    try {
      this.storage?.setItem(PENDING_ORDER_KEY, JSON.stringify(order));
    } catch {
      // storageは復帰の最適化であり、失敗を注文本体へ波及させない(送信自体は続行する)。
    }
  }

  /**
   * 確定した(成功/終端失敗の)注文だけを消す。他の注文で上書きされていたら消さない
   * (例: 2タブで別々の注文が走っていた場合に、片方の完了で相手の未完了注文を巻き込んで消さない)。
   */
  clearPending(order: PendingShopOrder): void {
    try {
      const stored = parsePendingOrder(this.storage?.getItem(PENDING_ORDER_KEY) ?? null);
      if (stored && !sameOrder(stored, order)) return;
      this.storage?.removeItem(PENDING_ORDER_KEY);
    } catch {
      // 同上。
    }
  }
}
