/**
 * NPC固定買取(OLG-208) — 純粋ロジック。
 * 仕様: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 6.5「カード売却」/6.6「NPCシングルカード店」
 *
 * 価格の表そのもの(レアリティ別固定買取額)はOLG-204のブースター期待清算額検査
 * (engine/test/boosterPack.test.ts)と同じ表を共有する必要があるため、
 * engine/src/boosterPack.tsのNPC_BUYBACK_PRICE_BPをそのまま再輸出する(二重管理しない)。
 * ここは「printingIdから買取額とoracleIdを引く」「個体が売却できるか判定する」だけの
 * 薄い純粋関数を持つ。card_instance台帳への反映・BP付与・日次上限のtransaction整合は
 * server/src/ledger/npcBuyback.ts(OLG-200の上)が担う。
 */
import { cardByPrintingId } from './cards';
import { NPC_BUYBACK_PRICE_BP } from './boosterPack';
import type { OracleId, PrintingId, Rarity } from './types';

export { NPC_BUYBACK_PRICE_BP } from './boosterPack';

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
