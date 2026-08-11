/**
 * NPCシングルカード店(OLG-208〜210)の純粋ロジックのテスト。
 * 仕様: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 6.5「カード売却」/6.6「NPCシングルカード店」
 */
import { describe, expect, it } from 'vitest';
import { ALL_CARDS } from '../src/cards';
import { NPC_BUYBACK_PRICE_BP } from '../src/boosterPack';
import { RARITIES } from '../src/types';
import {
  ACCOUNT_DAILY_BUYBACK_CAP_BP,
  ACCOUNT_DAILY_ORACLE_BUYBACK_CAP,
  ACCOUNT_ORACLE_PURCHASE_CAP,
  ACCOUNT_ORACLE_PURCHASE_WINDOW_DAYS,
  GLOBAL_DAILY_BUYBACK_CAP_BP,
  NPC_MARKET_TARGET_STOCK,
  NPC_SALE_PRICE_BP,
  ONBOARDING_BOUND_OBTAINED_VIA,
  checkSellEligibility,
  npcBuybackQuoteForPrinting,
  npcMarketPurchaseQuoteForPrinting,
  planDailyStockAdjustment,
  planSystemSeedBatch,
} from '../src/npcBuyback';

describe('日次上限(仕様6.6)', () => {
  it('1アカウント150 BP/日、同一oracleId 4個体/日', () => {
    expect(ACCOUNT_DAILY_BUYBACK_CAP_BP).toBe(150);
    expect(ACCOUNT_DAILY_ORACLE_BUYBACK_CAP).toBe(4);
  });

  it('全体hard capは招待35人ぶん(5,250 BP/日)で決定済み', () => {
    expect(GLOBAL_DAILY_BUYBACK_CAP_BP).toBe(5_250);
  });
});

describe('npcBuybackQuoteForPrinting', () => {
  it('公開カードすべてでレアリティ別固定買取表と一致する額を返す', () => {
    for (const card of ALL_CARDS) {
      const quote = npcBuybackQuoteForPrinting(card.printingId);
      expect(quote.oracleId).toBe(card.oracleId);
      expect(quote.rarity).toBe(card.rarity);
      expect(quote.priceBp).toBe(NPC_BUYBACK_PRICE_BP[card.rarity]);
      expect(quote.priceBp).toBeGreaterThan(0);
    }
  });

  it('未知のprintingIdは例外', () => {
    expect(() => npcBuybackQuoteForPrinting('9-Z999-C')).toThrow();
  });
});

describe('checkSellEligibility', () => {
  const base = {
    ownerType: 'ACCOUNT' as const,
    ownerAccountId: 'acc-1',
    state: 'AVAILABLE',
    obtainedVia: 'BOOSTER_PURCHASE',
    requestingAccountId: 'acc-1',
  };

  it('所持者本人・AVAILABLE・onboarding_boundでなければ売却可能(null)', () => {
    expect(checkSellEligibility(base)).toBeNull();
  });

  it('別アカウント所持や運営在庫はNOT_OWNER', () => {
    expect(checkSellEligibility({ ...base, ownerAccountId: 'acc-2' })).toBe('NOT_OWNER');
    expect(
      checkSellEligibility({ ...base, ownerType: 'SYSTEM_SHOP', ownerAccountId: null }),
    ).toBe('NOT_OWNER');
  });

  it('MATCH_LOCKED/TRADE_ESCROW/FROZEN等AVAILABLE以外はNOT_AVAILABLE', () => {
    for (const state of ['MATCH_LOCKED', 'TRADE_ESCROW', 'FROZEN', 'REVOKED', 'SYSTEM_STOCK']) {
      expect(checkSellEligibility({ ...base, state })).toBe('NOT_AVAILABLE');
    }
  });

  it('初回無償starter由来(obtained_via=STARTER_FREE)はONBOARDING_BOUND', () => {
    expect(
      checkSellEligibility({ ...base, obtainedVia: ONBOARDING_BOUND_OBTAINED_VIA }),
    ).toBe('ONBOARDING_BOUND');
  });
});

describe('買い占め対策の窓(仕様6.6)', () => {
  it('1アカウント・同一oracleIdにつき直近7日で5個体まで', () => {
    expect(ACCOUNT_ORACLE_PURCHASE_WINDOW_DAYS).toBe(7);
    expect(ACCOUNT_ORACLE_PURCHASE_CAP).toBe(5);
  });
});

describe('NPC_SALE_PRICE_BP(初期β販売基準価格)', () => {
  it('仕様6.6の表と一致する', () => {
    expect(NPC_SALE_PRICE_BP).toEqual({
      C: 15,
      UC: 30,
      R: 60,
      SR: 120,
      SSR: 240,
      USR: 360,
      LSR: 480,
    });
  });

  it('同じレアリティの買取価格を常に上回る(購入直後の売却でBPが増えない)', () => {
    for (const rarity of RARITIES) {
      expect(NPC_SALE_PRICE_BP[rarity]).toBeGreaterThan(NPC_BUYBACK_PRICE_BP[rarity]);
    }
  });
});

describe('NPC_MARKET_TARGET_STOCK(仕様6.6のPrintingごとの目標在庫)', () => {
  it('仕様6.6の表と一致し、すべて正の整数', () => {
    expect(NPC_MARKET_TARGET_STOCK).toEqual({
      C: 12,
      UC: 10,
      R: 8,
      SR: 6,
      SSR: 4,
      USR: 2,
      LSR: 1,
    });
    for (const rarity of RARITIES) {
      expect(Number.isInteger(NPC_MARKET_TARGET_STOCK[rarity])).toBe(true);
      expect(NPC_MARKET_TARGET_STOCK[rarity]).toBeGreaterThan(0);
    }
  });
});

describe('npcMarketPurchaseQuoteForPrinting', () => {
  it('公開カードすべてでレアリティ別販売基準価格表と一致する額を返す', () => {
    for (const card of ALL_CARDS) {
      const quote = npcMarketPurchaseQuoteForPrinting(card.printingId);
      expect(quote.oracleId).toBe(card.oracleId);
      expect(quote.rarity).toBe(card.rarity);
      expect(quote.priceBp).toBe(NPC_SALE_PRICE_BP[card.rarity]);
      expect(quote.priceBp).toBeGreaterThan(0);
    }
  });

  it('未知のprintingIdは例外', () => {
    expect(() => npcMarketPurchaseQuoteForPrinting('9-Z999-C')).toThrow();
  });
});

describe('planSystemSeedBatch(OLG-209残り: SYSTEM_SEED hard cap判定、仕様6.6 1021-1024行)', () => {
  const base = {
    printingId: '1-A001-C' as const,
    quantity: 5,
    reason: '初期安全在庫の補充',
    approvedBy: 'ops-racc',
    alreadyIssuedInWindow: 0,
    hardCapPerWindow: 20,
  };

  it('hard cap内なら承認しplanを返す', () => {
    const result = planSystemSeedBatch(base);
    expect(result).toEqual({
      ok: true,
      plan: {
        printingId: base.printingId,
        quantity: base.quantity,
        reason: base.reason,
        approvedBy: base.approvedBy,
      },
    });
  });

  it('数量が0以下・非整数はQUANTITY_INVALID', () => {
    expect(planSystemSeedBatch({ ...base, quantity: 0 })).toEqual({ ok: false, reason: 'QUANTITY_INVALID' });
    expect(planSystemSeedBatch({ ...base, quantity: -1 })).toEqual({ ok: false, reason: 'QUANTITY_INVALID' });
    expect(planSystemSeedBatch({ ...base, quantity: 1.5 })).toEqual({ ok: false, reason: 'QUANTITY_INVALID' });
  });

  it('理由・承認者が空文字/空白のみはそれぞれ拒否(監査ログの必須項目)', () => {
    expect(planSystemSeedBatch({ ...base, reason: '' })).toEqual({ ok: false, reason: 'REASON_REQUIRED' });
    expect(planSystemSeedBatch({ ...base, reason: '   ' })).toEqual({ ok: false, reason: 'REASON_REQUIRED' });
    expect(planSystemSeedBatch({ ...base, approvedBy: '' })).toEqual({ ok: false, reason: 'APPROVER_REQUIRED' });
  });

  it('残り枠を超える数量はHARD_CAP_EXCEEDEDと残り枠を返す', () => {
    const result = planSystemSeedBatch({ ...base, quantity: 10, alreadyIssuedInWindow: 15, hardCapPerWindow: 20 });
    expect(result).toEqual({ ok: false, reason: 'HARD_CAP_EXCEEDED', remaining: 5 });
  });

  it('既に上限を超過済みでもremainingは0未満にならない', () => {
    const result = planSystemSeedBatch({ ...base, quantity: 1, alreadyIssuedInWindow: 25, hardCapPerWindow: 20 });
    expect(result).toEqual({ ok: false, reason: 'HARD_CAP_EXCEEDED', remaining: 0 });
  });

  it('残り枠ちょうどの数量は承認する(境界)', () => {
    const result = planSystemSeedBatch({ ...base, quantity: 5, alreadyIssuedInWindow: 15, hardCapPerWindow: 20 });
    expect(result.ok).toBe(true);
  });
});

describe('planDailyStockAdjustment(OLG-209残り: SELLABLE⇔ARCHIVE振り分け、仕様6.6 1026-1029行)', () => {
  const target = NPC_MARKET_TARGET_STOCK.C; // 12

  it('SELLABLEが目標〜2倍の範囲内なら何もしない', () => {
    const sellable = Array.from({ length: target }, (_, i) => ({ instanceId: `s${i}`, enteredStockAt: i }));
    expect(planDailyStockAdjustment({ rarity: 'C', sellable, archive: [] })).toEqual({
      toArchive: [],
      toRestock: [],
    });
    const atCeiling = Array.from({ length: target * 2 }, (_, i) => ({ instanceId: `s${i}`, enteredStockAt: i }));
    expect(planDailyStockAdjustment({ rarity: 'C', sellable: atCeiling, archive: [] })).toEqual({
      toArchive: [],
      toRestock: [],
    });
  });

  it('SELLABLEが目標の2倍を超えたら、超過分を新しい個体から優先してARCHIVEへ移す', () => {
    // 目標12・2倍24に対し26個体(超過2)。enteredStockAtが大きい(新しい)ものが優先的にARCHIVE対象。
    const sellable = Array.from({ length: target * 2 + 2 }, (_, i) => ({ instanceId: `s${i}`, enteredStockAt: i }));
    const result = planDailyStockAdjustment({ rarity: 'C', sellable, archive: [] });
    expect(result.toRestock).toEqual([]);
    expect(result.toArchive).toHaveLength(2);
    // 最も新しい(enteredStockAtが最大)2件が対象、古い個体は残す
    expect(result.toArchive).toEqual(['s25', 's24']);
  });

  it('SELLABLEが目標未満なら、ARCHIVEの古い個体から目標数まで戻す', () => {
    const sellable = [{ instanceId: 's0', enteredStockAt: 100 }]; // 1個(目標12に対し不足11)
    const archive = [
      { instanceId: 'a-old', enteredStockAt: 1 },
      { instanceId: 'a-mid', enteredStockAt: 2 },
      { instanceId: 'a-new', enteredStockAt: 3 },
    ];
    const result = planDailyStockAdjustment({ rarity: 'C', sellable, archive });
    expect(result.toArchive).toEqual([]);
    // ARCHIVE在庫が3個しかなく不足分11に満たない場合は、あるだけ古い順に全部戻す
    expect(result.toRestock).toEqual(['a-old', 'a-mid', 'a-new']);
  });

  it('ARCHIVEが不足分より多い場合は必要数だけ古い順に戻す', () => {
    const sellable: { instanceId: string; enteredStockAt: number }[] = [];
    const archive = Array.from({ length: 30 }, (_, i) => ({ instanceId: `a${i}`, enteredStockAt: i }));
    const result = planDailyStockAdjustment({ rarity: 'LSR', sellable, archive }); // 目標1
    expect(result.toRestock).toEqual(['a0']);
  });
});
