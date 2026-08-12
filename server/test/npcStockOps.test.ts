import { describe, expect, it, vi } from 'vitest';
import { ALL_CARDS } from '@bravers/engine';
import { deterministicCardInstanceId } from '../src/ledger/deterministicCardInstanceId';
import { runDailyStockAdjustment, runSystemSeedBatch } from '../src/ledger/npcStockOps';
import type {
  IssueCardInstanceInput,
  OwnershipBpLedgerStore,
  RecordAdminAuditLogInput,
  TransferCardInstanceInput,
} from '../src/ledger/ownershipBpLedgerStore';

const SOME_CARD = ALL_CARDS[0]!;

function fakeStore(overrides: Partial<OwnershipBpLedgerStore> = {}): OwnershipBpLedgerStore {
  return {
    async issueCardInstance() {
      throw new Error('issueCardInstance not stubbed');
    },
    async transferCardInstance() {
      throw new Error('transferCardInstance not stubbed');
    },
    async recordBpTransaction() {
      throw new Error('not used by npcStockOps');
    },
    async claimFreeStarter() {
      throw new Error('not used by npcStockOps');
    },
    async reservePackOrder() {
      throw new Error('not used by npcStockOps');
    },
    async finalizePackOrder() {
      throw new Error('not used by npcStockOps');
    },
    async sellCardInstanceToNpc() {
      throw new Error('not used by npcStockOps');
    },
    async buyCardInstanceFromNpc() {
      throw new Error('not used by npcStockOps');
    },
    async recordAdminAuditLog() {
      throw new Error('recordAdminAuditLog not stubbed');
    },
    async listNpcStockInstances() {
      throw new Error('not used by npcStockOps');
    },
    ...overrides,
  };
}

describe('OLG-209残り runSystemSeedBatch', () => {
  it('hard capを超える要求はDBへ何も書かず却下する', async () => {
    const issueCardInstance = vi.fn();
    const recordAdminAuditLog = vi.fn();
    const store = fakeStore({ issueCardInstance, recordAdminAuditLog });

    const result = await runSystemSeedBatch(store, {
      batchId: 'vol1-launch',
      printingId: SOME_CARD.printingId,
      quantity: 10,
      reason: '初期安全在庫',
      approvedBy: 'racc',
      alreadyIssuedInWindow: 95,
      hardCapPerWindow: 100,
    });

    expect(result).toEqual({ outcome: 'rejected', reason: 'HARD_CAP_EXCEEDED', remaining: 5 });
    expect(issueCardInstance).not.toHaveBeenCalled();
    expect(recordAdminAuditLog).not.toHaveBeenCalled();
  });

  it('理由/承認者が空なら却下する', async () => {
    const store = fakeStore();
    const result = await runSystemSeedBatch(store, {
      batchId: 'vol1-launch',
      printingId: SOME_CARD.printingId,
      quantity: 1,
      reason: '  ',
      approvedBy: 'racc',
      alreadyIssuedInWindow: 0,
      hardCapPerWindow: 100,
    });
    expect(result).toEqual({ outcome: 'rejected', reason: 'REASON_REQUIRED' });
  });

  it('承認されたら数量分のSYSTEM_STOCK個体を発行し、監査ログを1件残す', async () => {
    const issued: IssueCardInstanceInput[] = [];
    const issueCardInstance = vi.fn(async (input: IssueCardInstanceInput) => {
      issued.push(input);
      return { outcome: 'issued' as const, instanceId: input.instanceId, publicSerialNo: issued.length, version: 1 };
    });
    const audited: RecordAdminAuditLogInput[] = [];
    const recordAdminAuditLog = vi.fn(async (input: RecordAdminAuditLogInput) => {
      audited.push(input);
      return { outcome: 'recorded' as const, auditId: 1 };
    });
    const store = fakeStore({ issueCardInstance, recordAdminAuditLog });

    const result = await runSystemSeedBatch(store, {
      batchId: 'vol1-launch',
      printingId: SOME_CARD.printingId,
      quantity: 3,
      reason: '初期安全在庫',
      approvedBy: 'racc',
      alreadyIssuedInWindow: 0,
      hardCapPerWindow: 100,
    });

    expect(result.outcome).toBe('seeded');
    if (result.outcome !== 'seeded') throw new Error('unreachable');
    expect(result.instanceIds).toHaveLength(3);
    expect(new Set(result.instanceIds).size).toBe(3);
    expect(issued).toHaveLength(3);
    for (const input of issued) {
      expect(input.ownerType).toBe('SYSTEM_SHOP');
      expect(input.ownerAccountId).toBeNull();
      expect(input.state).toBe('SYSTEM_STOCK');
      expect(input.obtainedVia).toBe('SYSTEM_SEED');
      expect(input.printingId).toBe(SOME_CARD.printingId);
    }
    expect(audited).toHaveLength(1);
    expect(audited[0]?.action).toBe('SYSTEM_SEED_BATCH');
    expect(audited[0]?.actor).toBe('racc');
    expect(audited[0]?.referenceType).toBe('SYSTEM_SEED_BATCH');
  });

  it('同じbatchIdの再送は同じinstanceIdへ収束する(冪等)', async () => {
    const first = await deterministicCardInstanceId('system-seed', 'vol1-launch', SOME_CARD.printingId, '0');
    const issueCardInstance = vi.fn(async (input: IssueCardInstanceInput) => ({
      outcome: 'issued' as const,
      instanceId: input.instanceId,
      publicSerialNo: 1,
      version: 1,
    }));
    const store = fakeStore({
      issueCardInstance,
      recordAdminAuditLog: async () => ({ outcome: 'recorded', auditId: 1 }),
    });

    const result = await runSystemSeedBatch(store, {
      batchId: 'vol1-launch',
      printingId: SOME_CARD.printingId,
      quantity: 1,
      reason: '初期安全在庫',
      approvedBy: 'racc',
      alreadyIssuedInWindow: 0,
      hardCapPerWindow: 100,
    });

    expect(result.outcome).toBe('seeded');
    if (result.outcome !== 'seeded') throw new Error('unreachable');
    expect(result.instanceIds).toEqual([first]);
  });
});

describe('OLG-209残り runDailyStockAdjustment', () => {
  it('目標〜2倍の範囲内なら何もせず、監査ログも残さない', async () => {
    const transferCardInstance = vi.fn();
    const recordAdminAuditLog = vi.fn();
    const store = fakeStore({ transferCardInstance, recordAdminAuditLog });

    const result = await runDailyStockAdjustment(store, {
      batchId: '2026-08-12',
      printingId: SOME_CARD.printingId,
      rarity: SOME_CARD.rarity,
      sellable: [{ instanceId: 'inst-1', enteredStockAt: 0 }],
      archive: [],
      actor: 'SYSTEM_CRON',
    });

    expect(result).toEqual({ outcome: 'no_change' });
    expect(transferCardInstance).not.toHaveBeenCalled();
    expect(recordAdminAuditLog).not.toHaveBeenCalled();
  });

  it('超過分をARCHIVEへ移し、監査ログを1件残す', async () => {
    // C(target=12, ceiling=24)を想定できるカードを探す
    const cCard = ALL_CARDS.find((card) => card.rarity === 'C')!;
    const sellable = Array.from({ length: 25 }, (_, i) => ({ instanceId: `inst-${i}`, enteredStockAt: i }));
    const transfers: TransferCardInstanceInput[] = [];
    const transferCardInstance = vi.fn(async (input: TransferCardInstanceInput) => {
      transfers.push(input);
      return {
        outcome: 'transferred' as const,
        instanceId: input.instanceId,
        ownerType: input.toOwnerType,
        ownerAccountId: input.toOwnerAccountId,
        instanceState: input.toState,
        version: 2,
        eventId: 1,
      };
    });
    const recordAdminAuditLog = vi.fn(async () => ({ outcome: 'recorded' as const, auditId: 7 }));
    const store = fakeStore({ transferCardInstance, recordAdminAuditLog });

    const result = await runDailyStockAdjustment(store, {
      batchId: '2026-08-12',
      printingId: cCard.printingId,
      rarity: 'C',
      sellable,
      archive: [],
      actor: 'SYSTEM_CRON',
    });

    expect(result.outcome).toBe('adjusted');
    if (result.outcome !== 'adjusted') throw new Error('unreachable');
    expect(result.plan.toArchive).toHaveLength(1);
    expect(result.failed).toEqual([]);
    expect(transfers).toHaveLength(1);
    expect(transfers[0]?.toState).toBe('SYSTEM_STOCK_ARCHIVE');
    expect(recordAdminAuditLog).toHaveBeenCalledOnce();
  });

  it('並行更新でstate_mismatchが起きた個体はfailedへ残るが処理は続く', async () => {
    const cCard = ALL_CARDS.find((card) => card.rarity === 'C')!;
    const sellable = [{ instanceId: 'inst-only', enteredStockAt: 0 }];
    const archive = Array.from({ length: 3 }, (_, i) => ({ instanceId: `arch-${i}`, enteredStockAt: i }));
    const transferCardInstance = vi.fn(async (input: TransferCardInstanceInput) => {
      if (input.instanceId === 'arch-1') {
        return {
          outcome: 'state_mismatch' as const,
          instanceId: input.instanceId,
          ownerType: 'SYSTEM_SHOP' as const,
          ownerAccountId: null,
          instanceState: 'AVAILABLE' as const,
          version: 3,
        };
      }
      return {
        outcome: 'transferred' as const,
        instanceId: input.instanceId,
        ownerType: input.toOwnerType,
        ownerAccountId: input.toOwnerAccountId,
        instanceState: input.toState,
        version: 2,
        eventId: 1,
      };
    });
    const store = fakeStore({
      transferCardInstance,
      recordAdminAuditLog: async () => ({ outcome: 'recorded', auditId: 1 }),
    });

    const result = await runDailyStockAdjustment(store, {
      batchId: '2026-08-12',
      printingId: cCard.printingId,
      rarity: 'C',
      sellable,
      archive,
      actor: 'SYSTEM_CRON',
    });

    expect(result.outcome).toBe('adjusted');
    if (result.outcome !== 'adjusted') throw new Error('unreachable');
    expect(result.failed).toEqual(['arch-1']);
    expect(transferCardInstance).toHaveBeenCalledTimes(3);
  });
});
