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
