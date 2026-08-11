/**
 * OLG-209残り: SYSTEM_SEED(安全在庫補充)batch実行とSELLABLE⇔ARCHIVE日次振り分けのDB配線。
 *
 * 「何を・どれだけ動かすか」の判定はengine/src/npcBuyback.tsのplanSystemSeedBatch/
 * planDailyStockAdjustmentが持つ(純粋関数、engineBattleAdapter経由でのみimportする)。
 * ここはその計画をOLG-200のissueCardInstance/transferCardInstanceへ配線し、
 * 何を・誰が・なぜ動かしたかをrecordAdminAuditLog(server/migrations/20260812110000)へ残すだけの薄い層。
 *
 * 呼び出し元の責務(このファイルの外):
 * - SYSTEM_SEEDの実行権限(誰が呼べるか)の認証
 * - hardCapPerWindow/alreadyIssuedInWindowの実際の数値決定(まだracc決定事項として残っている、
 *   docs/ONLINE_IMPLEMENTATION_BACKLOG.md OLG-209節参照)
 * - 日次振り分けの起動契機(毎日04:00 JSTのcron trigger、まだ未配線)
 * - sellable/archiveの実個体一覧をDBから引く(このファイルはリストを受け取るだけで自分では引かない)
 */
import {
  planDailyStockAdjustment,
  planSystemSeedBatch,
  type DailyStockAdjustmentPlan,
  type Rarity,
  type StockInstanceRef,
  type SystemSeedBatchRejectReason,
} from '../battle/engineBattleAdapter';
import { deterministicCardInstanceId } from './deterministicCardInstanceId';
import type { OwnershipBpLedgerStore } from './ownershipBpLedgerStore';

export interface RunSystemSeedBatchInput {
  /** この補充操作を一意に識別する呼び出し側のID(同じIDの再送は同じ結果に収束する) */
  batchId: string;
  printingId: string;
  quantity: number;
  reason: string;
  approvedBy: string;
  alreadyIssuedInWindow: number;
  hardCapPerWindow: number;
}

export type RunSystemSeedBatchOutcome =
  | { outcome: 'seeded'; instanceIds: string[]; auditId: number }
  | { outcome: 'rejected'; reason: SystemSeedBatchRejectReason; remaining?: number };

function systemSeedReferenceId(batchId: string): string {
  return `system-seed-${batchId}`;
}

/** SYSTEM_SEED batch(仕様6.6「開始時、新弾時、承認済み安全在庫補充」)を検査し、通れば発行する */
export async function runSystemSeedBatch(
  store: OwnershipBpLedgerStore,
  input: RunSystemSeedBatchInput,
): Promise<RunSystemSeedBatchOutcome> {
  const plan = planSystemSeedBatch({
    printingId: input.printingId,
    quantity: input.quantity,
    reason: input.reason,
    approvedBy: input.approvedBy,
    alreadyIssuedInWindow: input.alreadyIssuedInWindow,
    hardCapPerWindow: input.hardCapPerWindow,
  });
  if (!plan.ok) {
    return { outcome: 'rejected', reason: plan.reason, remaining: plan.remaining };
  }

  const referenceId = systemSeedReferenceId(input.batchId);
  const instanceIds: string[] = [];
  for (let occurrence = 0; occurrence < plan.plan.quantity; occurrence += 1) {
    const instanceId = await deterministicCardInstanceId(
      'system-seed',
      input.batchId,
      plan.plan.printingId,
      String(occurrence),
    );
    const issued = await store.issueCardInstance({
      instanceId,
      printingId: plan.plan.printingId,
      ownerType: 'SYSTEM_SHOP',
      ownerAccountId: null,
      state: 'SYSTEM_STOCK',
      finish: 'STANDARD',
      obtainedVia: 'SYSTEM_SEED',
      obtainedReferenceId: referenceId,
      actorType: 'SYSTEM',
      reason: 'SYSTEM_SEED_BATCH',
      referenceType: 'SYSTEM_SEED_BATCH',
      referenceId,
    });
    instanceIds.push(issued.instanceId);
  }

  const audit = await store.recordAdminAuditLog({
    action: 'SYSTEM_SEED_BATCH',
    actor: plan.plan.approvedBy,
    reason: plan.plan.reason,
    referenceType: 'SYSTEM_SEED_BATCH',
    referenceId,
    detail: { printingId: plan.plan.printingId, quantity: plan.plan.quantity, instanceIds },
  });

  return { outcome: 'seeded', instanceIds, auditId: audit.auditId };
}

export interface RunDailyStockAdjustmentInput {
  /** この日次振り分け実行を一意に識別する呼び出し側のID(JST日付+printingIdなど) */
  batchId: string;
  printingId: string;
  rarity: Rarity;
  sellable: readonly StockInstanceRef[];
  archive: readonly StockInstanceRef[];
  actor: string;
}

export type RunDailyStockAdjustmentOutcome =
  | { outcome: 'no_change' }
  | {
      outcome: 'adjusted';
      plan: DailyStockAdjustmentPlan;
      failed: string[];
      auditId: number;
    };

function dailyStockAdjustmentReferenceId(batchId: string): string {
  return `daily-stock-adjustment-${batchId}`;
}

/** 毎日04:00 JSTの更新(仕様6.6)で1 printingId分のSELLABLE⇔ARCHIVE振り分けを実行する */
export async function runDailyStockAdjustment(
  store: OwnershipBpLedgerStore,
  input: RunDailyStockAdjustmentInput,
): Promise<RunDailyStockAdjustmentOutcome> {
  const plan = planDailyStockAdjustment({
    rarity: input.rarity,
    sellable: input.sellable,
    archive: input.archive,
  });
  if (plan.toArchive.length === 0 && plan.toRestock.length === 0) {
    return { outcome: 'no_change' };
  }

  const referenceId = dailyStockAdjustmentReferenceId(input.batchId);
  const failed: string[] = [];

  for (const instanceId of plan.toArchive) {
    const result = await store.transferCardInstance({
      instanceId,
      expectedOwnerType: 'SYSTEM_SHOP',
      expectedOwnerAccountId: null,
      expectedState: 'SYSTEM_STOCK',
      toOwnerType: 'SYSTEM_SHOP',
      toOwnerAccountId: null,
      toState: 'SYSTEM_STOCK_ARCHIVE',
      actorType: 'SYSTEM',
      reason: 'DAILY_STOCK_ARCHIVE',
      referenceType: 'DAILY_STOCK_ADJUSTMENT',
      referenceId,
    });
    if (result.outcome === 'state_mismatch') failed.push(instanceId);
  }

  for (const instanceId of plan.toRestock) {
    const result = await store.transferCardInstance({
      instanceId,
      expectedOwnerType: 'SYSTEM_SHOP',
      expectedOwnerAccountId: null,
      expectedState: 'SYSTEM_STOCK_ARCHIVE',
      toOwnerType: 'SYSTEM_SHOP',
      toOwnerAccountId: null,
      toState: 'SYSTEM_STOCK',
      actorType: 'SYSTEM',
      reason: 'DAILY_STOCK_RESTOCK',
      referenceType: 'DAILY_STOCK_ADJUSTMENT',
      referenceId,
    });
    if (result.outcome === 'state_mismatch') failed.push(instanceId);
  }

  const audit = await store.recordAdminAuditLog({
    action: 'DAILY_STOCK_ADJUSTMENT',
    actor: input.actor,
    reason: 'DAILY_STOCK_ADJUSTMENT_CRON',
    referenceType: 'DAILY_STOCK_ADJUSTMENT',
    referenceId,
    detail: {
      printingId: input.printingId,
      rarity: input.rarity,
      toArchive: plan.toArchive,
      toRestock: plan.toRestock,
      failed,
    },
  });

  return { outcome: 'adjusted', plan, failed, auditId: audit.auditId };
}
