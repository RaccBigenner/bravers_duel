import { describe, expect, it } from 'vitest';
import {
  BrowserShopTransport,
  SHOP_CLIENT_HEADER,
  SHOP_CLIENT_HEADER_VALUE,
  ShopTransportError,
} from '../src/online/shopTransport';
import type { ShopOrderStorageLike } from '../src/online/shopOrderStorage';

class MemoryStorage implements ShopOrderStorageLike {
  private readonly values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
}

function boosterOpenedBody() {
  return {
    pityState: 'NORMAL',
    printingIds: ['1-A001-C', '1-A002-C', '1-A003-C', '1-A004-UC', '1-A005-R'],
    instanceIds: ['i1', 'i2', 'i3', 'i4', 'i5'],
    balanceAfter: 850,
  };
}

describe('OLG-205 shopTransport', () => {
  it('openBoosterはIdempotency-Keyヘッダーを付け、成功したら台帳を消す', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({ input: String(input), init });
      return new Response(JSON.stringify(boosterOpenedBody()), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const storage = new MemoryStorage();
    const transport = new BrowserShopTransport({
      fetch,
      storage,
      createIdempotencyKey: () => 'fixed-key-1',
    });

    const result = await transport.openBooster();

    expect(result).toEqual({ kind: 'booster-open', ...boosterOpenedBody() });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toBe('/me/booster/open');
    expect(calls[0]?.init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
    const headers = new Headers(calls[0]?.init.headers);
    expect(headers.get(SHOP_CLIENT_HEADER)).toBe(SHOP_CLIENT_HEADER_VALUE);
    expect(headers.get('Idempotency-Key')).toBe('fixed-key-1');
    expect(transport.hasPendingOrder()).toBe(false);
  });

  it('通信が途中で切れた場合は台帳を残し、再送で同じIdempotency-Keyを使う', async () => {
    let calls = 0;
    const fetch = async (_input: RequestInfo | URL, init: RequestInit = {}) => {
      calls += 1;
      if (calls === 1) throw new TypeError('network error');
      const headers = new Headers(init.headers);
      expect(headers.get('Idempotency-Key')).toBe('fixed-key-2'); // 1回目と同じキー
      return new Response(JSON.stringify(boosterOpenedBody()), { status: 201 });
    };
    const storage = new MemoryStorage();
    const transport = new BrowserShopTransport({
      fetch,
      storage,
      createIdempotencyKey: () => 'fixed-key-2',
    });

    await expect(transport.openBooster()).rejects.toThrow(ShopTransportError);
    expect(transport.hasPendingOrder()).toBe(true); // 通信失敗では台帳を消さない

    const resumed = await transport.resumePendingOrder();
    expect(resumed).toEqual({ kind: 'booster-open', ...boosterOpenedBody() });
    expect(calls).toBe(2);
    expect(transport.hasPendingOrder()).toBe(false); // 成功したので消える
  });

  it('前回中断した注文が無い状態でresumePendingOrder()を呼ぶとnull(送信もしない)', async () => {
    let calls = 0;
    const fetch = async () => {
      calls += 1;
      return new Response('{}', { status: 201 });
    };
    const transport = new BrowserShopTransport({ fetch, storage: new MemoryStorage() });

    const resumed = await transport.resumePendingOrder();

    expect(resumed).toBeNull();
    expect(calls).toBe(0);
  });

  it('残高不足(409)は終端失敗として台帳を消し、balanceを添えて例外にする', async () => {
    const fetch = async () =>
      new Response(JSON.stringify({ error: 'BP_INSUFFICIENT_BALANCE', balance: 40 }), {
        status: 409,
      });
    const storage = new MemoryStorage();
    const transport = new BrowserShopTransport({ fetch, storage, createIdempotencyKey: () => 'k' });

    await expect(transport.purchaseStarter('STARTER_SLASH')).rejects.toMatchObject({
      kind: 'insufficient_balance',
      balance: 40,
    });
    expect(transport.hasPendingOrder()).toBe(false);
  });

  it('BOOSTER_ORDER_CONTENDED(503)は一時的失敗として台帳を残す', async () => {
    const fetch = async () =>
      new Response(JSON.stringify({ error: 'BOOSTER_ORDER_CONTENDED' }), { status: 503 });
    const storage = new MemoryStorage();
    const transport = new BrowserShopTransport({ fetch, storage, createIdempotencyKey: () => 'k' });

    await expect(transport.openBooster()).rejects.toMatchObject({ kind: 'contended' });
    expect(transport.hasPendingOrder()).toBe(true);
  });

  it('セッション切れ(401)は台帳を消して session エラーにする', async () => {
    const fetch = async () => new Response(JSON.stringify({ error: 'SESSION_REQUIRED' }), { status: 401 });
    const storage = new MemoryStorage();
    const transport = new BrowserShopTransport({ fetch, storage, createIdempotencyKey: () => 'k' });

    await expect(transport.openBooster()).rejects.toMatchObject({ kind: 'session' });
    expect(transport.hasPendingOrder()).toBe(false);
  });

  it('purchaseStarterはstarterIdをbodyへ入れ、台帳にも保存する', async () => {
    let sentBody: unknown;
    const fetch = async (_input: RequestInfo | URL, init: RequestInit = {}) => {
      sentBody = JSON.parse(String(init.body));
      return new Response(
        JSON.stringify({ starterId: 'STARTER_SLASH', instanceIds: ['i1'], balanceAfter: 0 }),
        { status: 201 },
      );
    };
    const storage = new MemoryStorage();
    const transport = new BrowserShopTransport({
      fetch,
      storage,
      createIdempotencyKey: () => 'purchase-key',
    });

    const result = await transport.purchaseStarter('STARTER_SLASH');

    expect(sentBody).toEqual({ starterId: 'STARTER_SLASH' });
    expect(result).toEqual({
      kind: 'starter-purchase',
      starterId: 'STARTER_SLASH',
      instanceIds: ['i1'],
      balanceAfter: 0,
    });
  });

  it('壊れたレスポンスはprotocolエラーにする', async () => {
    const fetch = async () => new Response('not json', { status: 201 });
    const transport = new BrowserShopTransport({
      fetch,
      storage: new MemoryStorage(),
      createIdempotencyKey: () => 'k',
    });

    await expect(transport.openBooster()).rejects.toMatchObject({ kind: 'protocol' });
  });
});

describe('OLG-211 shopTransport(NPCシングル購入/売却)', () => {
  it('buyCardはprintingIdをbodyへ入れ、/me/cards/buyへ200成功で台帳を消す', async () => {
    let sentBody: unknown;
    let sentPath: string | undefined;
    const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
      sentPath = String(input);
      sentBody = JSON.parse(String(init.body));
      return new Response(
        JSON.stringify({ instanceId: 'i-buy-1', priceBp: 60, balanceAfter: 940 }),
        { status: 200 },
      );
    };
    const storage = new MemoryStorage();
    const transport = new BrowserShopTransport({ fetch, storage, createIdempotencyKey: () => 'buy-key' });

    const result = await transport.buyCard('1-C001-XYZ');

    expect(sentPath).toBe('/me/cards/buy');
    expect(sentBody).toEqual({ printingId: '1-C001-XYZ' });
    expect(result).toEqual({
      kind: 'npc-market-buy',
      instanceId: 'i-buy-1',
      priceBp: 60,
      balanceAfter: 940,
    });
    expect(transport.hasPendingOrder()).toBe(false);
  });

  it('sellCardはprintingIdをbodyへ入れ、/me/cards/sellへ200成功で台帳を消す', async () => {
    let sentBody: unknown;
    let sentPath: string | undefined;
    const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
      sentPath = String(input);
      sentBody = JSON.parse(String(init.body));
      return new Response(
        JSON.stringify({ instanceId: 'i-sell-1', priceBp: 14, balanceAfter: 1014 }),
        { status: 200 },
      );
    };
    const storage = new MemoryStorage();
    const transport = new BrowserShopTransport({ fetch, storage, createIdempotencyKey: () => 'sell-key' });

    const result = await transport.sellCard('1-C001-XYZ');

    expect(sentPath).toBe('/me/cards/sell');
    expect(sentBody).toEqual({ printingId: '1-C001-XYZ' });
    expect(result).toEqual({
      kind: 'npc-buyback-sell',
      instanceId: 'i-sell-1',
      priceBp: 14,
      balanceAfter: 1014,
    });
    expect(transport.hasPendingOrder()).toBe(false);
  });

  it('NPC_MARKET_NO_STOCK(409)はno_stockとして台帳を消す', async () => {
    const fetch = async () => new Response(JSON.stringify({ error: 'NPC_MARKET_NO_STOCK' }), { status: 409 });
    const storage = new MemoryStorage();
    const transport = new BrowserShopTransport({ fetch, storage, createIdempotencyKey: () => 'k' });

    await expect(transport.buyCard('1-C001-XYZ')).rejects.toMatchObject({ kind: 'no_stock' });
    expect(transport.hasPendingOrder()).toBe(false);
  });

  it('NPC_MARKET_ACCOUNT_ORACLE_PURCHASE_CAP_EXCEEDED(409)はoracle_cap_exceededにする', async () => {
    const fetch = async () =>
      new Response(
        JSON.stringify({ error: 'NPC_MARKET_ACCOUNT_ORACLE_PURCHASE_CAP_EXCEEDED', boughtRecently: 5 }),
        { status: 409 },
      );
    const storage = new MemoryStorage();
    const transport = new BrowserShopTransport({ fetch, storage, createIdempotencyKey: () => 'k' });

    await expect(transport.buyCard('1-C001-XYZ')).rejects.toMatchObject({
      kind: 'oracle_cap_exceeded',
      balance: 5,
    });
  });

  it('NPC_BUYBACK_NO_SELLABLE_INSTANCE(409)はno_sellable_instanceにする', async () => {
    const fetch = async () =>
      new Response(JSON.stringify({ error: 'NPC_BUYBACK_NO_SELLABLE_INSTANCE' }), { status: 409 });
    const storage = new MemoryStorage();
    const transport = new BrowserShopTransport({ fetch, storage, createIdempotencyKey: () => 'k' });

    await expect(transport.sellCard('1-C001-XYZ')).rejects.toMatchObject({
      kind: 'no_sellable_instance',
    });
  });

  it('NPC_BUYBACK_ACCOUNT_DAILY_CAP_EXCEEDED(409)はdaily_cap_exceededにする', async () => {
    const fetch = async () =>
      new Response(
        JSON.stringify({ error: 'NPC_BUYBACK_ACCOUNT_DAILY_CAP_EXCEEDED', remainingBp: 10 }),
        { status: 409 },
      );
    const storage = new MemoryStorage();
    const transport = new BrowserShopTransport({ fetch, storage, createIdempotencyKey: () => 'k' });

    await expect(transport.sellCard('1-C001-XYZ')).rejects.toMatchObject({
      kind: 'daily_cap_exceeded',
      balance: 10,
    });
  });

  it('NPC_BUYBACK_ACCOUNT_ORACLE_CAP_EXCEEDED(409)はoracle_cap_exceededにする', async () => {
    const fetch = async () =>
      new Response(
        JSON.stringify({ error: 'NPC_BUYBACK_ACCOUNT_ORACLE_CAP_EXCEEDED', soldToday: 4 }),
        { status: 409 },
      );
    const storage = new MemoryStorage();
    const transport = new BrowserShopTransport({ fetch, storage, createIdempotencyKey: () => 'k' });

    await expect(transport.sellCard('1-C001-XYZ')).rejects.toMatchObject({
      kind: 'oracle_cap_exceeded',
      balance: 4,
    });
  });

  it('NPC_BUYBACK_GLOBAL_DAILY_CAP_EXCEEDED(409)はdaily_cap_exceededにする', async () => {
    const fetch = async () =>
      new Response(JSON.stringify({ error: 'NPC_BUYBACK_GLOBAL_DAILY_CAP_EXCEEDED' }), { status: 409 });
    const storage = new MemoryStorage();
    const transport = new BrowserShopTransport({ fetch, storage, createIdempotencyKey: () => 'k' });

    await expect(transport.sellCard('1-C001-XYZ')).rejects.toMatchObject({ kind: 'daily_cap_exceeded' });
  });

  it('PRINTING_NOT_FOUND(404)はnot_foundとして台帳を消す', async () => {
    const fetch = async () => new Response(JSON.stringify({ error: 'PRINTING_NOT_FOUND' }), { status: 404 });
    const storage = new MemoryStorage();
    const transport = new BrowserShopTransport({ fetch, storage, createIdempotencyKey: () => 'k' });

    await expect(transport.buyCard('1-C001-XYZ')).rejects.toMatchObject({ kind: 'not_found' });
    expect(transport.hasPendingOrder()).toBe(false);
  });

  it('通信が途中で切れても台帳を残し、再送で同じIdempotency-Keyのbuyを再送する', async () => {
    let calls = 0;
    const fetch = async (_input: RequestInfo | URL, init: RequestInit = {}) => {
      calls += 1;
      if (calls === 1) throw new TypeError('network error');
      const headers = new Headers(init.headers);
      expect(headers.get('Idempotency-Key')).toBe('resume-key');
      return new Response(
        JSON.stringify({ instanceId: 'i-buy-2', priceBp: 60, balanceAfter: 880 }),
        { status: 200 },
      );
    };
    const storage = new MemoryStorage();
    const transport = new BrowserShopTransport({
      fetch,
      storage,
      createIdempotencyKey: () => 'resume-key',
    });

    await expect(transport.buyCard('1-C001-XYZ')).rejects.toThrow(ShopTransportError);
    expect(transport.hasPendingOrder()).toBe(true);

    const resumed = await transport.resumePendingOrder();
    expect(resumed).toEqual({
      kind: 'npc-market-buy',
      instanceId: 'i-buy-2',
      priceBp: 60,
      balanceAfter: 880,
    });
    expect(calls).toBe(2);
    expect(transport.hasPendingOrder()).toBe(false);
  });
});
