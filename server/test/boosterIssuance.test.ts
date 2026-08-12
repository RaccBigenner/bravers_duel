import { describe, expect, it, vi } from 'vitest';
import { PACK_PRICE_BP } from '../src/battle/engineBattleAdapter';
import { OpenBoosterError, boosterOrderReferenceId, openBooster } from '../src/ledger/boosterIssuance';
import type {
  FinalizePackOrderInput,
  FinalizePackOrderResult,
  IssueCardInstanceInput,
  IssueCardInstanceResult,
  OwnershipBpLedgerStore,
  RecordBpTransactionInput,
  ReservePackOrderInput,
  ReservePackOrderResult,
} from '../src/ledger/ownershipBpLedgerStore';

const ACCOUNT_ID = '22222222-3333-4444-8555-666666666666';

/** テストは決定論のため常に同じ列を返すRngを注入する(0近辺=最初の枠、値を変えれば別レアリティになる) */
function fixedRng(...values: number[]) {
  let index = 0;
  return () => {
    const value = values[Math.min(index, values.length - 1)]!;
    index += 1;
    return value;
  };
}

interface FakeState {
  balance: number;
  pityCounter: number;
}

function fakeStore(
  state: FakeState,
  overrides: Partial<OwnershipBpLedgerStore> = {},
): OwnershipBpLedgerStore {
  const issued = new Map<string, IssueCardInstanceInput>();
  const charged = new Map<string, RecordBpTransactionInput>();
  const orders = new Map<
    string,
    { pityState: 'NORMAL' | 'PITY'; pityCounterBefore: number; drawn?: string[]; pityCounterAfter?: number }
  >();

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
      throw new Error('not used by boosterIssuance');
    },
    async recordBpTransaction(input: RecordBpTransactionInput) {
      const existing = charged.get(input.idempotencyKey);
      if (existing) return { outcome: 'replay' as const, transactionId: 1, balanceAfter: state.balance };
      if (state.balance + input.delta < 0) {
        return { outcome: 'insufficient_balance' as const, balance: state.balance };
      }
      state.balance += input.delta;
      charged.set(input.idempotencyKey, input);
      return { outcome: 'recorded' as const, transactionId: charged.size, balanceAfter: state.balance };
    },
    async claimFreeStarter() {
      throw new Error('not used by boosterIssuance');
    },
    async reservePackOrder(input: ReservePackOrderInput): Promise<ReservePackOrderResult> {
      const existing = orders.get(input.referenceId);
      if (existing?.drawn) {
        return {
          outcome: 'replay',
          referenceId: input.referenceId,
          pityState: existing.pityState,
          pityCounterBefore: existing.pityCounterBefore,
          drawnPrintingIds: existing.drawn,
          pityCounterAfter: existing.pityCounterAfter!,
        };
      }
      if (existing) {
        return {
          outcome: 'active_replay',
          referenceId: input.referenceId,
          pityState: existing.pityState,
          pityCounterBefore: existing.pityCounterBefore,
        };
      }
      const pityState = state.pityCounter >= input.pityThreshold - 1 ? 'PITY' : 'NORMAL';
      orders.set(input.referenceId, { pityState, pityCounterBefore: state.pityCounter });
      return { outcome: 'reserved', referenceId: input.referenceId, pityState, pityCounterBefore: state.pityCounter };
    },
    async finalizePackOrder(input: FinalizePackOrderInput): Promise<FinalizePackOrderResult> {
      const order = orders.get(input.referenceId);
      if (!order) throw new Error('order not reserved');
      if (order.drawn) {
        return {
          outcome: 'replay',
          pityState: order.pityState,
          drawnPrintingIds: order.drawn,
          pityCounterAfter: order.pityCounterAfter!,
        };
      }
      if (state.pityCounter !== order.pityCounterBefore) {
        return { outcome: 'stale_pity_state' };
      }
      order.drawn = input.drawnPrintingIds;
      order.pityCounterAfter = input.pityCounterAfter;
      state.pityCounter = input.pityCounterAfter;
      return { outcome: 'finalized', pityState: order.pityState, drawnPrintingIds: order.drawn, pityCounterAfter: state.pityCounter };
    },
    async sellCardInstanceToNpc() {
      throw new Error('not used by boosterIssuance');
    },
    async buyCardInstanceFromNpc() {
      throw new Error('not used by boosterIssuance');
    },
    async recordAdminAuditLog() {
      throw new Error('not used by boosterIssuance');
    },
    async listNpcStockInstances() {
      throw new Error('not used by boosterIssuance');
    },
    ...overrides,
  };
}

describe('OLG-204 openBooster', () => {
  it('150 BPを引き落とし、5枚のcard_instanceをACCOUNT/AVAILABLEで発行する', async () => {
    const state: FakeState = { balance: 10_000, pityCounter: 0 };
    const store = fakeStore(state);

    const result = await openBooster(
      store,
      { accountId: ACCOUNT_ID, idempotencyKey: 'order-1' },
      { rng: () => fixedRng(0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01) },
    );

    expect(result.outcome).toBe('opened');
    if (result.outcome !== 'opened') throw new Error('unreachable');
    expect(result.printingIds).toHaveLength(5);
    expect(result.instanceIds).toHaveLength(5);
    expect(new Set(result.instanceIds).size).toBe(5);
    expect(result.balanceAfter).toBe(10_000 - PACK_PRICE_BP);
    expect(state.pityCounter).toBeGreaterThanOrEqual(0);
  });

  it('残高不足ならreserve/finalizeを一切呼ばずinsufficient_balanceを返す', async () => {
    const state: FakeState = { balance: 10, pityCounter: 0 };
    const reservePackOrder = vi.fn();
    const store = fakeStore(state, { reservePackOrder });

    const result = await openBooster(store, { accountId: ACCOUNT_ID, idempotencyKey: 'order-1' });

    expect(result).toEqual({ outcome: 'insufficient_balance', balance: 10 });
    expect(reservePackOrder).not.toHaveBeenCalled();
  });

  it('同じIdempotency-Keyの再送は同じ5枚・同じinstance_idへ収束する(抽選をやり直さない)', async () => {
    const state: FakeState = { balance: 10_000, pityCounter: 0 };
    const store = fakeStore(state);
    const rng = () => fixedRng(0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01);

    const first = await openBooster(store, { accountId: ACCOUNT_ID, idempotencyKey: 'order-1' }, { rng });
    // 2回目はrngを変えても、finalize済みorderのreplayを使うので結果は変わらないはず
    const second = await openBooster(
      store,
      { accountId: ACCOUNT_ID, idempotencyKey: 'order-1' },
      { rng: () => fixedRng(0.99, 0.99, 0.99, 0.99, 0.99, 0.99, 0.99, 0.99, 0.99, 0.99) },
    );

    expect(first.outcome).toBe('opened');
    expect(second.outcome).toBe('opened');
    if (first.outcome !== 'opened' || second.outcome !== 'opened') throw new Error('unreachable');
    expect(second.printingIds).toEqual(first.printingIds);
    expect(second.instanceIds).toEqual(first.instanceIds);
    expect(second.balanceAfter).toBe(first.balanceAfter);
  });

  it('違うIdempotency-Keyでの2回目の開封はcounterを引き継ぎ、別々のinstance_idを発行する', async () => {
    const state: FakeState = { balance: 10_000, pityCounter: 0 };
    const store = fakeStore(state);
    const rng = () => fixedRng(0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01);

    const first = await openBooster(store, { accountId: ACCOUNT_ID, idempotencyKey: 'order-1' }, { rng });
    const second = await openBooster(store, { accountId: ACCOUNT_ID, idempotencyKey: 'order-2' }, { rng });

    expect(first.outcome).toBe('opened');
    expect(second.outcome).toBe('opened');
    if (first.outcome !== 'opened' || second.outcome !== 'opened') throw new Error('unreachable');
    for (const id of second.instanceIds) {
      expect(first.instanceIds).not.toContain(id);
    }
    expect(second.balanceAfter).toBe(first.balanceAfter - PACK_PRICE_BP);
  });

  it('stale_pity_stateが続く場合はBOOSTER_ORDER_CONTENDEDで諦める(無限ループしない)', async () => {
    const state: FakeState = { balance: 10_000, pityCounter: 0 };
    const store = fakeStore(state, {
      finalizePackOrder: async () => ({ outcome: 'stale_pity_state' }),
    });

    await expect(
      openBooster(store, { accountId: ACCOUNT_ID, idempotencyKey: 'order-1' }),
    ).rejects.toThrow(OpenBoosterError);
  });

  it('別accountの同じIdempotency-Keyとは衝突しない(referenceIdがaccountIdで束縛される)', () => {
    const idA = boosterOrderReferenceId('account-a', 'order-1');
    const idB = boosterOrderReferenceId('account-b', 'order-1');
    expect(idA).not.toBe(idB);
  });

  it('発行はBOOSTER_PURCHASEとして記録し、onboarding_boundを付けない', async () => {
    const state: FakeState = { balance: 10_000, pityCounter: 0 };
    const issueCardInstance = vi.fn(fakeStore(state).issueCardInstance);
    const store = fakeStore(state, { issueCardInstance });

    await openBooster(
      store,
      { accountId: ACCOUNT_ID, idempotencyKey: 'order-1' },
      { rng: () => fixedRng(0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01) },
    );

    for (const call of issueCardInstance.mock.calls) {
      const input = call[0] as IssueCardInstanceInput;
      expect(input.obtainedVia).toBe('BOOSTER_PURCHASE');
      expect(input.ownerType).toBe('ACCOUNT');
      expect(input.ownerAccountId).toBe(ACCOUNT_ID);
      expect(input.state).toBe('AVAILABLE');
    }
  });
});
