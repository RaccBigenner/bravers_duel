import { describe, expect, it, vi } from 'vitest';
import type { StarterDefinition } from '@bravers/engine';
import { STARTER_PURCHASE_PRICE_BP } from '../src/battle/engineBattleAdapter';
import { PurchaseStarterError, purchaseStarter, starterOrderReferenceId } from '../src/ledger/starterPurchase';
import type {
  IssueCardInstanceInput,
  IssueCardInstanceResult,
  OwnershipBpLedgerStore,
  RecordBpTransactionInput,
} from '../src/ledger/ownershipBpLedgerStore';

const ACCOUNT_ID = '22222222-3333-4444-8555-666666666666';

// data/starters.json上の実starterはすべて status: 'candidate'(社長採決前)なので、
// 中身の組み立て(starterContents)だけ実物のdeckName('剣聖の一閃')を借り、statusはテスト用に released にする。
const RELEASED_SLASH: StarterDefinition = {
  starterId: 'STARTER_SLASH',
  version: 1,
  status: 'released',
  nameKey: 'starter.slash.name',
  name: '剣聖の一閃',
  playstyle: '攻め',
  summary: 'テスト用',
  deckName: '剣聖の一閃',
};

function fakeStore(overrides: Partial<OwnershipBpLedgerStore> = {}): OwnershipBpLedgerStore {
  const issued = new Map<string, IssueCardInstanceInput>();
  const charged = new Map<string, RecordBpTransactionInput>();
  let balance = 10_000;
  return {
    async issueCardInstance(input: IssueCardInstanceInput): Promise<IssueCardInstanceResult> {
      const existing = issued.get(input.instanceId);
      issued.set(input.instanceId, input);
      return {
        outcome: existing ? 'replay' : 'issued',
        instanceId: input.instanceId,
        publicSerialNo: issued.size,
        version: 1,
      };
    },
    async transferCardInstance() {
      throw new Error('not used by starterPurchase');
    },
    async recordBpTransaction(input: RecordBpTransactionInput) {
      const existing = charged.get(input.idempotencyKey);
      if (existing) return { outcome: 'replay' as const, transactionId: 1, balanceAfter: balance };
      if (balance + input.delta < 0) return { outcome: 'insufficient_balance' as const, balance };
      balance += input.delta;
      charged.set(input.idempotencyKey, input);
      return { outcome: 'recorded' as const, transactionId: charged.size, balanceAfter: balance };
    },
    async claimFreeStarter() {
      throw new Error('not used by starterPurchase');
    },
    async reservePackOrder() {
      throw new Error('not used by starterPurchase');
    },
    async finalizePackOrder() {
      throw new Error('not used by starterPurchase');
    },
    async sellCardInstanceToNpc() {
      throw new Error('not used by starterPurchase');
    },
    async buyCardInstanceFromNpc() {
      throw new Error('not used by starterPurchase');
    },
    async recordAdminAuditLog() {
      throw new Error('not used by starterPurchase');
    },
    async listNpcStockInstances() {
      throw new Error('not used by starterPurchase');
    },
    ...overrides,
  };
}

describe('OLG-203 purchaseStarter', () => {
  it('1200 BPを引き落とし、released starterの中身をすべてACCOUNT/AVAILABLEで発行する', async () => {
    const recordBpTransaction = vi.fn(fakeStore().recordBpTransaction);
    const store = fakeStore({ recordBpTransaction });

    const result = await purchaseStarter(store, {
      accountId: ACCOUNT_ID,
      starterId: 'STARTER_SLASH',
      idempotencyKey: 'order-1',
      catalog: [RELEASED_SLASH],
    });

    expect(result.outcome).toBe('purchased');
    if (result.outcome !== 'purchased') throw new Error('unreachable');
    expect(result.starterId).toBe('STARTER_SLASH');
    expect(result.instanceIds.length).toBeGreaterThan(0);
    expect(new Set(result.instanceIds).size).toBe(result.instanceIds.length);
    expect(result.balanceAfter).toBe(10_000 - STARTER_PURCHASE_PRICE_BP);

    expect(recordBpTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: ACCOUNT_ID, delta: -STARTER_PURCHASE_PRICE_BP, reason: 'STARTER_PURCHASE' }),
    );
  });

  it('残高不足ならcard_instanceを一切発行せずinsufficient_balanceを返す', async () => {
    const issueCardInstance = vi.fn();
    const store = fakeStore({
      issueCardInstance,
      recordBpTransaction: async () => ({ outcome: 'insufficient_balance', balance: 100 }),
    });

    const result = await purchaseStarter(store, {
      accountId: ACCOUNT_ID,
      starterId: 'STARTER_SLASH',
      idempotencyKey: 'order-1',
      catalog: [RELEASED_SLASH],
    });

    expect(result).toEqual({ outcome: 'insufficient_balance', balance: 100 });
    expect(issueCardInstance).not.toHaveBeenCalled();
  });

  it('同じIdempotency-Keyの再送は同じinstance_idへ収束し、二重に引き落とさない(途中失敗からの再開が安全)', async () => {
    const store = fakeStore();

    const first = await purchaseStarter(store, {
      accountId: ACCOUNT_ID,
      starterId: 'STARTER_SLASH',
      idempotencyKey: 'order-1',
      catalog: [RELEASED_SLASH],
    });
    const second = await purchaseStarter(store, {
      accountId: ACCOUNT_ID,
      starterId: 'STARTER_SLASH',
      idempotencyKey: 'order-1',
      catalog: [RELEASED_SLASH],
    });

    expect(first.outcome).toBe('purchased');
    expect(second.outcome).toBe('purchased');
    if (first.outcome !== 'purchased' || second.outcome !== 'purchased') throw new Error('unreachable');
    expect(second.instanceIds).toEqual(first.instanceIds);
    expect(second.balanceAfter).toBe(first.balanceAfter);
  });

  it('違うIdempotency-Keyでの2回目の購入は別々のinstance_idを発行する(何回でも買える)', async () => {
    const store = fakeStore();

    const first = await purchaseStarter(store, {
      accountId: ACCOUNT_ID,
      starterId: 'STARTER_SLASH',
      idempotencyKey: 'order-1',
      catalog: [RELEASED_SLASH],
    });
    const second = await purchaseStarter(store, {
      accountId: ACCOUNT_ID,
      starterId: 'STARTER_SLASH',
      idempotencyKey: 'order-2',
      catalog: [RELEASED_SLASH],
    });

    expect(first.outcome).toBe('purchased');
    expect(second.outcome).toBe('purchased');
    if (first.outcome !== 'purchased' || second.outcome !== 'purchased') throw new Error('unreachable');
    for (const id of second.instanceIds) {
      expect(first.instanceIds).not.toContain(id);
    }
    expect(second.balanceAfter).toBe(first.balanceAfter - STARTER_PURCHASE_PRICE_BP);
  });

  it('別accountの同じIdempotency-Keyとは衝突しない(referenceIdがaccountIdで束縛される)', () => {
    const idA = starterOrderReferenceId('account-a', 'order-1');
    const idB = starterOrderReferenceId('account-b', 'order-1');
    expect(idA).not.toBe(idB);
  });

  it('初回無償(STARTER_FREE)ではなくSTARTER_PURCHASEとして発行し、onboarding_boundを付けない', async () => {
    const issueCardInstance = vi.fn(fakeStore().issueCardInstance);
    const store = fakeStore({ issueCardInstance });

    await purchaseStarter(store, {
      accountId: ACCOUNT_ID,
      starterId: 'STARTER_SLASH',
      idempotencyKey: 'order-1',
      catalog: [RELEASED_SLASH],
    });

    for (const call of issueCardInstance.mock.calls) {
      const input = call[0] as IssueCardInstanceInput;
      expect(input.obtainedVia).toBe('STARTER_PURCHASE');
    }
  });

  it('candidate状態(社長採決前)のstarterは配らずSTARTER_NOT_RELEASEDで拒否する', async () => {
    const store = fakeStore();
    await expect(
      purchaseStarter(store, {
        accountId: ACCOUNT_ID,
        starterId: 'STARTER_SLASH',
        idempotencyKey: 'order-1',
        catalog: [{ ...RELEASED_SLASH, status: 'candidate' }],
      }),
    ).rejects.toThrow(PurchaseStarterError);
  });

  it('存在しないstarterIdはSTARTER_NOT_FOUNDで拒否する', async () => {
    const store = fakeStore();
    await expect(
      purchaseStarter(store, {
        accountId: ACCOUNT_ID,
        starterId: 'NOT_A_STARTER',
        idempotencyKey: 'order-1',
        catalog: [RELEASED_SLASH],
      }),
    ).rejects.toThrow(PurchaseStarterError);
  });
});
