/**
 * OLG-209残り: 毎日04:00 JSTのSELLABLE⇔ARCHIVE日次振り分けを、全printingId分まとめて実行する。
 *
 * npcStockOps.tsのrunDailyStockAdjustmentは「1 printingId分の実行」だけを受け持ち、
 * 対象個体一覧をDBから引く責務を持たない(ファイル冒頭コメント参照)。ここはその2つを
 * ALL_CARDS(公開済みカードだけを含む唯一の情報源、engineBattleAdapter経由)の
 * 全printingId分だけ束ねる、cronから呼ばれる薄い起動口。
 *
 * 呼び出し元の責務(このファイルの外):
 * - cronそのものの起動契機(Cloudflare Workers Cron Trigger、server/src/index.tsのscheduled())
 * - ledger storeの構築(SUPABASE_URL/SUPABASE_SECRET_KEYからcredentialを組む)
 */
import { ALL_CARDS } from '../battle/engineBattleAdapter';
import { runDailyStockAdjustment, type RunDailyStockAdjustmentOutcome } from './npcStockOps';
import type { OwnershipBpLedgerStore } from './ownershipBpLedgerStore';

const JST_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export interface RunDailyStockAdjustmentForAllPrintingsInput {
  /** JST日付(YYYY-MM-DD)。この日の実行を一意に識別し、同じ日の再送はprintingIdごとに同じ結果へ収束する。 */
  jstDate: string;
  actor: string;
}

export interface PrintingDailyStockAdjustmentResult {
  printingId: string;
  outcome: RunDailyStockAdjustmentOutcome;
}

export interface RunDailyStockAdjustmentForAllPrintingsResult {
  jstDate: string;
  printingCount: number;
  adjustedCount: number;
  failedInstanceCount: number;
  results: PrintingDailyStockAdjustmentResult[];
}

function uniquePrintings(): Array<{ printingId: string; rarity: (typeof ALL_CARDS)[number]['rarity'] }> {
  const seen = new Set<string>();
  const out: Array<{ printingId: string; rarity: (typeof ALL_CARDS)[number]['rarity'] }> = [];
  for (const card of ALL_CARDS) {
    if (seen.has(card.printingId)) continue;
    seen.add(card.printingId);
    out.push({ printingId: card.printingId, rarity: card.rarity });
  }
  return out;
}

/**
 * 公開済み全printingId分のSELLABLE⇔ARCHIVE日次振り分けを順番に実行する。
 * 1件ずつ`listNpcStockInstances`でDBから在庫一覧を引き、`runDailyStockAdjustment`へ渡す。
 * 途中のprintingIdで例外が起きても、それ以前に確定した振り分けは既にDBへ反映済みのまま残る
 * (このファイルは複数printingIdをまたぐ単一transactionを作らない。printingId間は独立)。
 */
export async function runDailyStockAdjustmentForAllPrintings(
  store: OwnershipBpLedgerStore,
  input: RunDailyStockAdjustmentForAllPrintingsInput,
): Promise<RunDailyStockAdjustmentForAllPrintingsResult> {
  if (!JST_DATE_PATTERN.test(input.jstDate)) {
    throw new Error('RUN_DAILY_STOCK_ADJUSTMENT_JST_DATE_INVALID');
  }
  if (!input.actor || input.actor.length > 128) {
    throw new Error('RUN_DAILY_STOCK_ADJUSTMENT_ACTOR_INVALID');
  }

  const results: PrintingDailyStockAdjustmentResult[] = [];
  let adjustedCount = 0;
  let failedInstanceCount = 0;

  for (const { printingId, rarity } of uniquePrintings()) {
    const { sellable, archive } = await store.listNpcStockInstances({ printingId });
    const outcome = await runDailyStockAdjustment(store, {
      batchId: `${input.jstDate}-${printingId}`,
      printingId,
      rarity,
      sellable,
      archive,
      actor: input.actor,
    });
    if (outcome.outcome === 'adjusted') {
      adjustedCount += 1;
      failedInstanceCount += outcome.failed.length;
    }
    results.push({ printingId, outcome });
  }

  return {
    jstDate: input.jstDate,
    printingCount: results.length,
    adjustedCount,
    failedInstanceCount,
    results,
  };
}
