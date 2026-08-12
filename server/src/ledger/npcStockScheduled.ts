/**
 * OLG-209残り: Cloudflare Workers Cron Trigger(毎日04:00 JST、server/wrangler.jsoncのtriggers.crons)
 * から呼ばれるscheduled()本体。server/src/index.tsのscheduled()から呼ばれる想定で、
 * Workerのenv bindingsからledger storeを組み立て、全printingId分の日次SELLABLE⇔ARCHIVE振り分け
 * (server/src/ledger/npcStockCron.ts)を実行するだけの薄い層。
 *
 * 失敗時はここで握りつぶさずそのまま投げる(runDailyStockAdjustment/runSystemSeedBatchは両方とも
 * batchIdベースで冪等なため、Cloudflareのcron再試行やracc/CIによる手動再実行で安全にやり直せる。
 * 握りつぶすと「今日は振り分けが起きなかった」ことに誰も気付けなくなる)。
 */
import {
  createSessionRuntimeConfig,
  type SessionRuntimeBindings,
} from '../auth/sessionRuntimeConfig';
import { SupabaseOwnershipBpLedgerStore, type OwnershipBpLedgerStore } from './ownershipBpLedgerStore';
import type { SessionStoreCredential } from '../auth/supabaseSessionStore';
import {
  runDailyStockAdjustmentForAllPrintings,
  type RunDailyStockAdjustmentForAllPrintingsResult,
} from './npcStockCron';

const SYSTEM_CRON_ACTOR = 'SYSTEM_CRON';
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** JSTはUTC+9固定・夏時間なしのため、タイムゾーンDBを引かず単純な加算で決定的に求められる。 */
export function jstDateFromEpochMs(epochMs: number): string {
  const jst = new Date(epochMs + JST_OFFSET_MS);
  const year = jst.getUTCFullYear();
  const month = String(jst.getUTCMonth() + 1).padStart(2, '0');
  const day = String(jst.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export interface NpcStockScheduledDependencies {
  createLedgerStore(credential: SessionStoreCredential): OwnershipBpLedgerStore;
}

const DEFAULT_DEPENDENCIES = Object.freeze({
  createLedgerStore: (credential) =>
    new SupabaseOwnershipBpLedgerStore(credential, { timeoutMs: 60_000 }),
} satisfies NpcStockScheduledDependencies);

export async function runDailyStockAdjustmentScheduled(
  scheduledTimeEpochMs: number,
  bindings: SessionRuntimeBindings,
  dependencies: NpcStockScheduledDependencies = DEFAULT_DEPENDENCIES,
): Promise<RunDailyStockAdjustmentForAllPrintingsResult> {
  const config = createSessionRuntimeConfig(bindings);
  const store = dependencies.createLedgerStore(config.storeCredential);
  const result = await runDailyStockAdjustmentForAllPrintings(store, {
    jstDate: jstDateFromEpochMs(scheduledTimeEpochMs),
    actor: SYSTEM_CRON_ACTOR,
  });
  console.log(
    'npc_stock_daily_adjustment',
    result.jstDate,
    `printings=${result.printingCount}`,
    `adjusted=${result.adjustedCount}`,
    `failedInstances=${result.failedInstanceCount}`,
  );
  return result;
}
