/**
 * NPCシングルカード店(OLG-208〜210) — 純粋ロジック。
 * 仕様: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 6.5「カード売却」/6.6「NPCシングルカード店」
 *
 * 売却(OLG-208)の買取価格表(レアリティ別固定買取額)はOLG-204のブースター期待清算額検査
 * (engine/test/boosterPack.test.ts)と同じ表を共有する必要があるため、
 * engine/src/boosterPack.tsのNPC_BUYBACK_PRICE_BPをそのまま再輸出する(二重管理しない)。
 * 購入(OLG-209/210)の販売価格表(NPC_SALE_PRICE_BP)・目標在庫はここで持つ
 * (booster側のEV検査とは関係ないため)。
 *
 * ここは「printingIdから価格・oracleIdを引く」「個体が売却/購入できるか判定する」だけの
 * 薄い純粋関数を持つ。card_instance台帳への反映・BP授受・上限のtransaction整合は
 * server/src/ledger/npcBuyback.ts(OLG-200の上)が担う。
 */
import { cardByPrintingId } from './cards';
import { NPC_BUYBACK_PRICE_BP } from './boosterPack';
import type { OracleId, PrintingId, Rarity } from './types';

export { NPC_BUYBACK_PRICE_BP } from './boosterPack';

/** NPCの販売基準価格(仕様6.6「初期β価格と在庫」)。同じPrintingの買取価格を常に上回る */
export const NPC_SALE_PRICE_BP: Readonly<Record<Rarity, number>> = Object.freeze({
  C: 15,
  UC: 30,
  R: 60,
  SR: 120,
  SSR: 240,
  USR: 360,
  LSR: 480,
});

/**
 * Printingごとの目標在庫(仕様6.6)。`planDailyStockAdjustment`のSELLABLE⇔ARCHIVE振り分けと
 * `planSystemSeedBatch`呼び出し側(補充量の目安)が参照する。
 */
export const NPC_MARKET_TARGET_STOCK: Readonly<Record<Rarity, number>> = Object.freeze({
  C: 12,
  UC: 10,
  R: 8,
  SR: 6,
  SSR: 4,
  USR: 2,
  LSR: 1,
});

/** 買い占め対策: 1アカウント・同一oracleIdにつき購入できる直近日数の窓(仕様6.6) */
export const ACCOUNT_ORACLE_PURCHASE_WINDOW_DAYS = 7;
/** 買い占め対策: その窓の中で購入できる上限個体数(仕様6.6) */
export const ACCOUNT_ORACLE_PURCHASE_CAP = 5;

/** 1アカウントの日次買取上限(BP) — 仕様6.6 */
export const ACCOUNT_DAILY_BUYBACK_CAP_BP = 150;
/** 同一oracleIdの日次買取上限(個体数/日) — 仕様6.6 */
export const ACCOUNT_DAILY_ORACLE_BUYBACK_CAP = 4;
/**
 * 全体の日次買取hard cap(BP)。招待35人×1人150 BP/日で決定
 * (MARKETING-001 8/7 racc承認、仕様6.6決定事項一覧)。招待人数を増やす前にこの値も更新すること。
 */
export const GLOBAL_DAILY_BUYBACK_CAP_BP = 5_250;
/** onboarding_bound(初回無償starter)を示すcard_instance.obtained_via値。売却不可の判定に使う */
export const ONBOARDING_BOUND_OBTAINED_VIA = 'STARTER_FREE';
/** 売却可能なcard_instance.state */
const SELLABLE_INSTANCE_STATE = 'AVAILABLE';

export interface NpcBuybackQuote {
  printingId: PrintingId;
  oracleId: OracleId;
  rarity: Rarity;
  priceBp: number;
}

/** printingIdから買取額・oracleId・レアリティを引く。未知のprintingIdは例外(公開カードのみ対象) */
export function npcBuybackQuoteForPrinting(printingId: PrintingId): NpcBuybackQuote {
  const card = cardByPrintingId(printingId);
  return {
    printingId: card.printingId,
    oracleId: card.oracleId,
    rarity: card.rarity,
    priceBp: NPC_BUYBACK_PRICE_BP[card.rarity],
  };
}

export type SellIneligibleReason = 'NOT_OWNER' | 'NOT_AVAILABLE' | 'ONBOARDING_BOUND';

export interface SellEligibilityInput {
  ownerType: 'ACCOUNT' | 'SYSTEM_SHOP';
  ownerAccountId: string | null;
  state: string;
  obtainedVia: string;
  requestingAccountId: string;
}

/**
 * card_instanceの現在値からその個体が売却できるかを判定する。nullは売却可能を意味する。
 * ここでの判定はUI表示用の事前チェックであり、最終的な可否はDB側のFOR UPDATE lock後の
 * 再検査(server/migrations npc_buyback)がfail closedで確定する。
 */
export function checkSellEligibility(input: SellEligibilityInput): SellIneligibleReason | null {
  if (input.ownerType !== 'ACCOUNT' || input.ownerAccountId !== input.requestingAccountId) {
    return 'NOT_OWNER';
  }
  if (input.state !== SELLABLE_INSTANCE_STATE) return 'NOT_AVAILABLE';
  if (input.obtainedVia === ONBOARDING_BOUND_OBTAINED_VIA) return 'ONBOARDING_BOUND';
  return null;
}

export interface NpcMarketPurchaseQuote {
  printingId: PrintingId;
  oracleId: OracleId;
  rarity: Rarity;
  priceBp: number;
}

/** printingIdから販売価格・oracleId・レアリティを引く。未知のprintingIdは例外(公開カードのみ対象) */
export function npcMarketPurchaseQuoteForPrinting(printingId: PrintingId): NpcMarketPurchaseQuote {
  const card = cardByPrintingId(printingId);
  return {
    printingId: card.printingId,
    oracleId: card.oracleId,
    rarity: card.rarity,
    priceBp: NPC_SALE_PRICE_BP[card.rarity],
  };
}

/**
 * OLG-209残り: SYSTEM_SEED(安全在庫補充)とSELLABLE⇔ARCHIVE振り分け — 純粋ロジック。
 * 仕様: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 6.6「在庫と個体移転」1021〜1029行。
 *
 * DB書き込み(card_instance.state更新・admin_audit_log記録・トランザクション)は
 * server側の呼び出し元の責務。ここでは「何をどれだけ動かすべきか」だけを決定論的に決める。
 */

export interface SystemSeedBatchInput {
  printingId: PrintingId;
  /** 発行する個体数 */
  quantity: number;
  /** 補充理由(監査ログへそのまま残る、必須) */
  reason: string;
  /** 承認者(運営レビュー担当者、必須) */
  approvedBy: string;
  /** この弾/期間で呼び出し側が集計した、このbatch以前の発行済み数量 */
  alreadyIssuedInWindow: number;
  /** この弾/期間で発行してよい上限(版付き設定から呼び出し側が渡す。仕様6.6「発行hard cap」) */
  hardCapPerWindow: number;
}

export type SystemSeedBatchRejectReason =
  | 'QUANTITY_INVALID'
  | 'REASON_REQUIRED'
  | 'APPROVER_REQUIRED'
  | 'HARD_CAP_EXCEEDED';

export interface SystemSeedBatchPlan {
  printingId: PrintingId;
  quantity: number;
  reason: string;
  approvedBy: string;
}

export type PlanSystemSeedBatchResult =
  | { ok: true; plan: SystemSeedBatchPlan }
  | { ok: false; reason: SystemSeedBatchRejectReason; remaining?: number };

/**
 * SYSTEM_SEED batchを承認してよいか判定する(仕様6.6「理由/承認者/期間・弾ごとの発行hard capを監査する」)。
 * 在庫切れの購入要求を契機とした自動実行は仕様で禁止されているため、この関数は常に
 * 呼び出し側(運営操作)からの明示的な入力でのみ呼ばれる想定で、ここでは形式検査とhard cap判定だけ行う。
 */
export function planSystemSeedBatch(input: SystemSeedBatchInput): PlanSystemSeedBatchResult {
  if (!Number.isInteger(input.quantity) || input.quantity <= 0) {
    return { ok: false, reason: 'QUANTITY_INVALID' };
  }
  if (input.reason.trim().length === 0) {
    return { ok: false, reason: 'REASON_REQUIRED' };
  }
  if (input.approvedBy.trim().length === 0) {
    return { ok: false, reason: 'APPROVER_REQUIRED' };
  }
  const remaining = input.hardCapPerWindow - input.alreadyIssuedInWindow;
  if (input.quantity > remaining) {
    return { ok: false, reason: 'HARD_CAP_EXCEEDED', remaining: Math.max(remaining, 0) };
  }
  return {
    ok: true,
    plan: {
      printingId: input.printingId,
      quantity: input.quantity,
      reason: input.reason,
      approvedBy: input.approvedBy,
    },
  };
}

/** SELLABLE/ARCHIVE振り分け対象の個体(呼び出し側のcard_instanceから最小限だけ渡す) */
export interface StockInstanceRef {
  instanceId: string;
  /** 在庫へ入った時刻(epoch ms)。古い個体から優先して扱う(仕様6.6と同じFIFO順) */
  enteredStockAt: number;
}

export interface DailyStockAdjustmentInput {
  rarity: Rarity;
  /** 現在SELLABLEな同一printingIdの個体一覧 */
  sellable: readonly StockInstanceRef[];
  /** 現在ARCHIVEな同一printingIdの個体一覧 */
  archive: readonly StockInstanceRef[];
}

export interface DailyStockAdjustmentPlan {
  /** SELLABLE→ARCHIVEへ移す個体ID */
  toArchive: string[];
  /** ARCHIVE→SELLABLEへ戻す個体ID */
  toRestock: string[];
}

/**
 * 毎日04:00 JSTの更新時に呼ぶ、1 printingId分のSELLABLE⇔ARCHIVE振り分け計画(仕様6.6)。
 * - SELLABLEが目標在庫の2倍を超えたら、超過分をARCHIVEへ移す
 *   (次の購入割当ては古い個体から行われるため、超過分は新しく入った個体から優先して退避する)
 * - SELLABLEが目標未満なら、ARCHIVEの古い個体から目標数まで戻す
 * - 目標〜2倍の範囲内は何もしない
 */
export function planDailyStockAdjustment(input: DailyStockAdjustmentInput): DailyStockAdjustmentPlan {
  const target = NPC_MARKET_TARGET_STOCK[input.rarity];
  const ceiling = target * 2;

  if (input.sellable.length > ceiling) {
    const excessCount = input.sellable.length - ceiling;
    const newestFirst = [...input.sellable].sort((a, b) => b.enteredStockAt - a.enteredStockAt);
    return { toArchive: newestFirst.slice(0, excessCount).map((i) => i.instanceId), toRestock: [] };
  }

  if (input.sellable.length < target) {
    const neededCount = target - input.sellable.length;
    const oldestFirst = [...input.archive].sort((a, b) => a.enteredStockAt - b.enteredStockAt);
    return { toArchive: [], toRestock: oldestFirst.slice(0, neededCount).map((i) => i.instanceId) };
  }

  return { toArchive: [], toRestock: [] };
}
