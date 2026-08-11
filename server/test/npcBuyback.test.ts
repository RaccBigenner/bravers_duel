import { describe, expect, it, vi } from 'vitest';
import { ALL_CARDS } from '@bravers/engine';
import {
  ACCOUNT_DAILY_BUYBACK_CAP_BP,
  ACCOUNT_DAILY_ORACLE_BUYBACK_CAP,
  GLOBAL_DAILY_BUYBACK_CAP_BP,
  npcBuybackQuoteForPrinting,
} from '../src/battle/engineBattleAdapter';
import { SellCardToNpcError, npcBuybackOrderReferenceId, sellCardToNpc } from '../src/ledger/npcBuyback';
import type {
  OwnershipBpLedgerStore,
  SellCardInstanceToNpcInput,
} from '../src/ledger/ownershipBpLedgerStore';

const ACCOUNT_ID = '22222222-3333-4444-8555-666666666666';
const SOME_CARD = ALL_CARDS[0]!;
const QUOTE = npcBuybackQuoteForPrinting(SOME_CARD.printingId);

function fakeStore(overrides: Partial<OwnershipBpLedgerStore> = {}): OwnershipBpLedgerStore {
  return {
    async issueCardInstance() {
      throw new Error('not used by npcBuyback');
    },
    async transferCardInstance() {
      throw new Error('not used by npcBuyback');
    },
    async recordBpTransaction() {
      throw new Error('not used by npcBuyback');
    },
    async claimFreeStarter() {
      throw new Error('not used by npcBuyback');
    },
    async reservePackOrder() {
      throw new Error('not used by npcBuyback');
    },
    async finalizePackOrder() {
      throw new Error('not used by npcBuyback');
    },
    async sellCardInstanceToNpc() {
      throw new Error('sellCardInstanceToNpc not stubbed');
    },
    ...overrides,
  };
}

describe('OLG-208 sellCardToNpc', () => {
  it('printingIdから引いた買取額・oracleId・日次上限をそのままRPCへ渡す', async () => {
    const sellCardInstanceToNpc = vi.fn(
      async (input: SellCardInstanceToNpcInput) =>
        ({ outcome: 'settled' as const, instanceId: 'inst-1', balanceAfter: 1_000 + input.priceBp }),
    );
    const store = fakeStore({ sellCardInstanceToNpc });

    const result = await sellCardToNpc(store, {
      accountId: ACCOUNT_ID,
      printingId: SOME_CARD.printingId,
      idempotencyKey: 'sell-1',
    });

    expect(result.outcome).toBe('sold');
    if (result.outcome !== 'sold') throw new Error('unreachable');
    expect(result.instanceId).toBe('inst-1');
    expect(result.priceBp).toBe(QUOTE.priceBp);
    expect(result.balanceAfter).toBe(1_000 + QUOTE.priceBp);

    expect(sellCardInstanceToNpc).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      printingId: SOME_CARD.printingId,
      oracleId: QUOTE.oracleId,
      priceBp: QUOTE.priceBp,
      referenceId: npcBuybackOrderReferenceId(ACCOUNT_ID, 'sell-1'),
      idempotencyKey: npcBuybackOrderReferenceId(ACCOUNT_ID, 'sell-1'),
      accountDailyCapBp: ACCOUNT_DAILY_BUYBACK_CAP_BP,
      accountDailyOracleCap: ACCOUNT_DAILY_ORACLE_BUYBACK_CAP,
      globalDailyCapBp: GLOBAL_DAILY_BUYBACK_CAP_BP,
    });
  });

  it('同じIdempotency-Keyの再送はreplayでも同じ形の成功結果になる', async () => {
    const store = fakeStore({
      sellCardInstanceToNpc: async () => ({ outcome: 'replay', instanceId: 'inst-1', balanceAfter: 1_004 }),
    });

    const result = await sellCardToNpc(store, {
      accountId: ACCOUNT_ID,
      printingId: SOME_CARD.printingId,
      idempotencyKey: 'sell-1',
    });

    expect(result).toEqual({
      outcome: 'sold',
      instanceId: 'inst-1',
      priceBp: QUOTE.priceBp,
      balanceAfter: 1_004,
    });
  });

  it('売却可能な個体が無ければno_sellable_instanceをそのまま返す', async () => {
    const store = fakeStore({
      sellCardInstanceToNpc: async () => ({ outcome: 'no_sellable_instance' }),
    });

    const result = await sellCardToNpc(store, {
      accountId: ACCOUNT_ID,
      printingId: SOME_CARD.printingId,
      idempotencyKey: 'sell-1',
    });

    expect(result).toEqual({ outcome: 'no_sellable_instance' });
  });

  it.each([
    { outcome: 'account_daily_cap_exceeded' as const, remainingBp: 10 },
    { outcome: 'account_oracle_cap_exceeded' as const, soldToday: 4 },
    { outcome: 'global_daily_cap_exceeded' as const },
  ])('日次上限超過($outcome)はそのまま呼び出し側へ伝える', async (expected) => {
    const store = fakeStore({ sellCardInstanceToNpc: async () => expected });

    const result = await sellCardToNpc(store, {
      accountId: ACCOUNT_ID,
      printingId: SOME_CARD.printingId,
      idempotencyKey: 'sell-1',
    });

    expect(result).toEqual(expected);
  });

  it('未知のprintingIdはRPCを呼ばずPRINTING_NOT_FOUNDで拒否する', async () => {
    const sellCardInstanceToNpc = vi.fn();
    const store = fakeStore({ sellCardInstanceToNpc });

    await expect(
      sellCardToNpc(store, {
        accountId: ACCOUNT_ID,
        printingId: '9-Z999-C',
        idempotencyKey: 'sell-1',
      }),
    ).rejects.toBeInstanceOf(SellCardToNpcError);
    expect(sellCardInstanceToNpc).not.toHaveBeenCalled();
  });
});
