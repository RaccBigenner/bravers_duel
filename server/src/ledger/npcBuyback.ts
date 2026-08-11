/**
 * OLG-208/210: NPCシングルカード店の売却・購入。
 *
 * 価格・上限・売却可否の純粋ロジックはengine/src/npcBuyback.tsが持つ。ここは
 * account×Idempotency-Keyから導いたreferenceIdでOLG-200台帳の上のRPC
 * (server/migrations/20260811160000_npc_buyback.sql の`sell_card_instance_to_npc`、
 * server/migrations/20260811170000_npc_market_purchase.sql の`buy_card_instance_from_npc`)を
 * 1回呼ぶだけの薄い層。個体移転・BP授受・上限判定はそのRPCが単一transactionで確定するため、
 * booster/starterのような複数RPCの組み合わせは不要(外部乱数を挟まないため)。
 *
 * 冪等性: 呼び出し側(HTTP層)が発行するIdempotency-KeyをaccountIdで束縛したreferenceIdへ収束させる。
 * 同じキーの再送は個体を二重に動かさず、BPも二重に授受しない。
 */
import {
  ACCOUNT_DAILY_BUYBACK_CAP_BP,
  ACCOUNT_DAILY_ORACLE_BUYBACK_CAP,
  ACCOUNT_ORACLE_PURCHASE_CAP,
  ACCOUNT_ORACLE_PURCHASE_WINDOW_DAYS,
  GLOBAL_DAILY_BUYBACK_CAP_BP,
  npcBuybackQuoteForPrinting,
  npcMarketPurchaseQuoteForPrinting,
} from '../battle/engineBattleAdapter';
import type { OwnershipBpLedgerStore } from './ownershipBpLedgerStore';

export type SellCardToNpcOutcome =
  | { outcome: 'sold'; instanceId: string; priceBp: number; balanceAfter: number }
  | { outcome: 'no_sellable_instance' }
  | { outcome: 'account_daily_cap_exceeded'; remainingBp: number }
  | { outcome: 'account_oracle_cap_exceeded'; soldToday: number }
  | { outcome: 'global_daily_cap_exceeded' };

export type SellCardToNpcErrorCode = 'PRINTING_NOT_FOUND';

export class SellCardToNpcError extends Error {
  constructor(public readonly code: SellCardToNpcErrorCode) {
    super(code);
    this.name = 'SellCardToNpcError';
  }
}

export interface SellCardToNpcInput {
  accountId: string;
  printingId: string;
  /** クライアントが発行する再送識別子(HTTPのIdempotency-Keyヘッダー由来) */
  idempotencyKey: string;
}

/** 同じaccountの同じIdempotency-Keyは同じ注文へ、別accountの同じキーとは衝突させない */
export function npcBuybackOrderReferenceId(accountId: string, idempotencyKey: string): string {
  return `${accountId}-${idempotencyKey}`;
}

export async function sellCardToNpc(
  store: OwnershipBpLedgerStore,
  input: SellCardToNpcInput,
): Promise<SellCardToNpcOutcome> {
  let quote;
  try {
    quote = npcBuybackQuoteForPrinting(input.printingId);
  } catch {
    throw new SellCardToNpcError('PRINTING_NOT_FOUND');
  }

  const referenceId = npcBuybackOrderReferenceId(input.accountId, input.idempotencyKey);
  const result = await store.sellCardInstanceToNpc({
    accountId: input.accountId,
    printingId: quote.printingId,
    oracleId: quote.oracleId,
    priceBp: quote.priceBp,
    referenceId,
    idempotencyKey: referenceId,
    accountDailyCapBp: ACCOUNT_DAILY_BUYBACK_CAP_BP,
    accountDailyOracleCap: ACCOUNT_DAILY_ORACLE_BUYBACK_CAP,
    globalDailyCapBp: GLOBAL_DAILY_BUYBACK_CAP_BP,
  });

  if (
    result.outcome === 'no_sellable_instance'
    || result.outcome === 'account_daily_cap_exceeded'
    || result.outcome === 'account_oracle_cap_exceeded'
    || result.outcome === 'global_daily_cap_exceeded'
  ) {
    return result;
  }
  return {
    outcome: 'sold',
    instanceId: result.instanceId,
    priceBp: quote.priceBp,
    balanceAfter: result.balanceAfter,
  };
}

export type BuyCardFromNpcOutcome =
  | { outcome: 'bought'; instanceId: string; priceBp: number; balanceAfter: number }
  | { outcome: 'no_stock' }
  | { outcome: 'account_oracle_purchase_cap_exceeded'; boughtRecently: number }
  | { outcome: 'insufficient_balance'; balance: number };

export type BuyCardFromNpcErrorCode = 'PRINTING_NOT_FOUND';

export class BuyCardFromNpcError extends Error {
  constructor(public readonly code: BuyCardFromNpcErrorCode) {
    super(code);
    this.name = 'BuyCardFromNpcError';
  }
}

export interface BuyCardFromNpcInput {
  accountId: string;
  printingId: string;
  /** クライアントが発行する再送識別子(HTTPのIdempotency-Keyヘッダー由来) */
  idempotencyKey: string;
}

/** 同じaccountの同じIdempotency-Keyは同じ注文へ、別accountの同じキーとは衝突させない */
export function npcMarketPurchaseOrderReferenceId(accountId: string, idempotencyKey: string): string {
  return `${accountId}-${idempotencyKey}`;
}

export async function buyCardFromNpc(
  store: OwnershipBpLedgerStore,
  input: BuyCardFromNpcInput,
): Promise<BuyCardFromNpcOutcome> {
  let quote;
  try {
    quote = npcMarketPurchaseQuoteForPrinting(input.printingId);
  } catch {
    throw new BuyCardFromNpcError('PRINTING_NOT_FOUND');
  }

  const referenceId = npcMarketPurchaseOrderReferenceId(input.accountId, input.idempotencyKey);
  const result = await store.buyCardInstanceFromNpc({
    accountId: input.accountId,
    printingId: quote.printingId,
    oracleId: quote.oracleId,
    priceBp: quote.priceBp,
    referenceId,
    idempotencyKey: referenceId,
    accountOracleWindowDays: ACCOUNT_ORACLE_PURCHASE_WINDOW_DAYS,
    accountOracleCap: ACCOUNT_ORACLE_PURCHASE_CAP,
  });

  if (
    result.outcome === 'no_stock'
    || result.outcome === 'account_oracle_purchase_cap_exceeded'
    || result.outcome === 'insufficient_balance'
  ) {
    return result;
  }
  return {
    outcome: 'bought',
    instanceId: result.instanceId,
    priceBp: quote.priceBp,
    balanceAfter: result.balanceAfter,
  };
}
