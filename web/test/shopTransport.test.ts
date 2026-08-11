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
