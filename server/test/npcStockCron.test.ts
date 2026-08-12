import { describe, expect, it, vi } from 'vitest';
import { ALL_CARDS } from '@bravers/engine';
import { runDailyStockAdjustmentForAllPrintings } from '../src/ledger/npcStockCron';
import type {
  ListNpcStockInstancesInput,
  ListNpcStockInstancesResult,
  OwnershipBpLedgerStore,
  RecordAdminAuditLogInput,
} from '../src/ledger/ownershipBpLedgerStore';

const UNIQUE_PRINTING_IDS = [...new Set(ALL_CARDS.map((card) => card.printingId))];
const OVER_TARGET_PRINTING_ID = ALL_CARDS.find((card) => card.rarity === 'C')!.printingId;

function fakeStore(overrides: Partial<OwnershipBpLedgerStore> = {}): OwnershipBpLedgerStore {
  return {
    async issueCardInstance() {
      throw new Error('not used by npcStockCron');
    },
    async transferCardInstance() {
      throw new Error('transferCardInstance not stubbed');
    },
    async recordBpTransaction() {
      throw new Error('not used by npcStockCron');
    },
    async claimFreeStarter() {
      throw new Error('not used by npcStockCron');
    },
    async reservePackOrder() {
      throw new Error('not used by npcStockCron');
    },
    async finalizePackOrder() {
      throw new Error('not used by npcStockCron');
    },
    async sellCardInstanceToNpc() {
      throw new Error('not used by npcStockCron');
    },
    async buyCardInstanceFromNpc() {
      throw new Error('not used by npcStockCron');
    },
    async recordAdminAuditLog() {
      throw new Error('recordAdminAuditLog not stubbed');
    },
    async listNpcStockInstances() {
      throw new Error('listNpcStockInstances not stubbed');
    },
    ...overrides,
  };
}

describe('OLG-209残り runDailyStockAdjustmentForAllPrintings', () => {
  it('公開済み全printingIdぶん1回ずつ在庫を引き、日次振り分けへ渡す', async () => {
    const listed: string[] = [];
    const listNpcStockInstances = vi.fn(
      async ({ printingId }: ListNpcStockInstancesInput): Promise<ListNpcStockInstancesResult> => {
        listed.push(printingId);
        return { sellable: [{ instanceId: `${printingId}-0`, enteredStockAt: 0 }], archive: [] };
      },
    );
    const recordAdminAuditLog = vi.fn(async () => ({ outcome: 'recorded' as const, auditId: 1 }));
    const store = fakeStore({ listNpcStockInstances, recordAdminAuditLog });

    const result = await runDailyStockAdjustmentForAllPrintings(store, {
      jstDate: '2026-08-12',
      actor: 'SYSTEM_CRON',
    });

    expect(listed).toHaveLength(UNIQUE_PRINTING_IDS.length);
    expect(new Set(listed).size).toBe(UNIQUE_PRINTING_IDS.length);
    expect(result.printingCount).toBe(UNIQUE_PRINTING_IDS.length);
    // 全printingIdとも在庫1件(目標未満)のため、どこも振り分けは発生しない
    expect(result.adjustedCount).toBe(0);
    expect(result.failedInstanceCount).toBe(0);
    expect(recordAdminAuditLog).not.toHaveBeenCalled();
  });

  it('目標を超えたprintingIdだけ振り分けが発生し、集計に反映される', async () => {
    const listNpcStockInstances = vi.fn(
      async ({ printingId }: ListNpcStockInstancesInput): Promise<ListNpcStockInstancesResult> => {
        if (printingId === OVER_TARGET_PRINTING_ID) {
          return {
            sellable: Array.from({ length: 25 }, (_, i) => ({
              instanceId: `over-${i}`,
              enteredStockAt: i,
            })),
            archive: [],
          };
        }
        return { sellable: [], archive: [] };
      },
    );
    const audited: RecordAdminAuditLogInput[] = [];
    const recordAdminAuditLog = vi.fn(async (input: RecordAdminAuditLogInput) => {
      audited.push(input);
      return { outcome: 'recorded' as const, auditId: audited.length };
    });
    const transferCardInstance = vi.fn(async (input: { instanceId: string; toState: string; toOwnerType: 'ACCOUNT' | 'SYSTEM_SHOP'; toOwnerAccountId: string | null }) => ({
      outcome: 'transferred' as const,
      instanceId: input.instanceId,
      ownerType: input.toOwnerType,
      ownerAccountId: input.toOwnerAccountId,
      instanceState: input.toState as never,
      version: 2,
      eventId: 1,
    }));
    const store = fakeStore({ listNpcStockInstances, recordAdminAuditLog, transferCardInstance });

    const result = await runDailyStockAdjustmentForAllPrintings(store, {
      jstDate: '2026-08-12',
      actor: 'SYSTEM_CRON',
    });

    expect(result.adjustedCount).toBe(1);
    expect(result.failedInstanceCount).toBe(0);
    const overTargetResult = result.results.find((r) => r.printingId === OVER_TARGET_PRINTING_ID);
    expect(overTargetResult?.outcome.outcome).toBe('adjusted');
    expect(audited).toHaveLength(1);
    expect(audited[0]?.referenceId).toBe(`daily-stock-adjustment-2026-08-12-${OVER_TARGET_PRINTING_ID}`);
  });

  it('不正なJST日付はDBへ触る前に拒否する', async () => {
    const listNpcStockInstances = vi.fn();
    const store = fakeStore({ listNpcStockInstances });

    await expect(
      runDailyStockAdjustmentForAllPrintings(store, { jstDate: '2026/08/12', actor: 'SYSTEM_CRON' }),
    ).rejects.toThrow('RUN_DAILY_STOCK_ADJUSTMENT_JST_DATE_INVALID');
    expect(listNpcStockInstances).not.toHaveBeenCalled();
  });

  it('空のactorはDBへ触る前に拒否する', async () => {
    const listNpcStockInstances = vi.fn();
    const store = fakeStore({ listNpcStockInstances });

    await expect(
      runDailyStockAdjustmentForAllPrintings(store, { jstDate: '2026-08-12', actor: '' }),
    ).rejects.toThrow('RUN_DAILY_STOCK_ADJUSTMENT_ACTOR_INVALID');
    expect(listNpcStockInstances).not.toHaveBeenCalled();
  });
});
