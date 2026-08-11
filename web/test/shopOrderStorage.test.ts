import { describe, expect, it } from 'vitest';
import {
  ShopOrderStorage,
  type PendingShopOrder,
  type ShopOrderStorageLike,
} from '../src/online/shopOrderStorage';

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

describe('OLG-205 ShopOrderStorage', () => {
  it('書いたものをそのまま読み戻せる(booster-open)', () => {
    const storage = new ShopOrderStorage(new MemoryStorage());
    const order: PendingShopOrder = { kind: 'booster-open', idempotencyKey: 'abc-123' };
    storage.writePending(order);
    expect(storage.readPending()).toEqual(order);
  });

  it('書いたものをそのまま読み戻せる(starter-purchase)', () => {
    const storage = new ShopOrderStorage(new MemoryStorage());
    const order: PendingShopOrder = {
      kind: 'starter-purchase',
      idempotencyKey: 'xyz-789',
      starterId: 'STARTER_SLASH',
    };
    storage.writePending(order);
    expect(storage.readPending()).toEqual(order);
  });

  it('書いたものをそのまま読み戻せる(npc-market-buy)', () => {
    const storage = new ShopOrderStorage(new MemoryStorage());
    const order: PendingShopOrder = {
      kind: 'npc-market-buy',
      idempotencyKey: 'buy-1',
      printingId: '1-C001-XYZ',
    };
    storage.writePending(order);
    expect(storage.readPending()).toEqual(order);
  });

  it('書いたものをそのまま読み戻せる(npc-buyback-sell)', () => {
    const storage = new ShopOrderStorage(new MemoryStorage());
    const order: PendingShopOrder = {
      kind: 'npc-buyback-sell',
      idempotencyKey: 'sell-1',
      printingId: '1-C001-XYZ',
    };
    storage.writePending(order);
    expect(storage.readPending()).toEqual(order);
  });

  it('何も書かれていなければnull', () => {
    const storage = new ShopOrderStorage(new MemoryStorage());
    expect(storage.readPending()).toBeNull();
  });

  it('storageがnullでも例外にせずnullを返す(private mode等)', () => {
    const storage = new ShopOrderStorage(null);
    expect(storage.readPending()).toBeNull();
    expect(() => storage.writePending({ kind: 'booster-open', idempotencyKey: 'a' })).not.toThrow();
    expect(() => storage.clearPending({ kind: 'booster-open', idempotencyKey: 'a' })).not.toThrow();
  });

  it('壊れたJSON・余分なフィールド・不正な形式のidempotencyKey/starterIdはnull扱い', () => {
    const memory = new MemoryStorage();
    const storage = new ShopOrderStorage(memory);
    const key = 'bravers-duel:pending-shop-order:v1';

    memory.setItem(key, '{not json');
    expect(storage.readPending()).toBeNull();

    memory.setItem(key, JSON.stringify({ kind: 'booster-open', idempotencyKey: 'ok', extra: 1 }));
    expect(storage.readPending()).toBeNull();

    memory.setItem(key, JSON.stringify({ kind: 'booster-open', idempotencyKey: '' }));
    expect(storage.readPending()).toBeNull();

    memory.setItem(
      key,
      JSON.stringify({ kind: 'starter-purchase', idempotencyKey: 'ok', starterId: 'lowercase' }),
    );
    expect(storage.readPending()).toBeNull();

    memory.setItem(key, JSON.stringify({ kind: 'unknown-kind' }));
    expect(storage.readPending()).toBeNull();

    memory.setItem(
      key,
      JSON.stringify({ kind: 'npc-market-buy', idempotencyKey: 'ok', printingId: 'not-a-printing-id' }),
    );
    expect(storage.readPending()).toBeNull();

    memory.setItem(
      key,
      JSON.stringify({ kind: 'npc-buyback-sell', idempotencyKey: 'ok', printingId: '1-C001-XYZ', extra: 1 }),
    );
    expect(storage.readPending()).toBeNull();
  });

  it('一致する注文だけを消す(自分の注文完了で他の未完了注文を巻き込んで消さない)', () => {
    const storage = new ShopOrderStorage(new MemoryStorage());
    const mine: PendingShopOrder = { kind: 'booster-open', idempotencyKey: 'mine' };
    const other: PendingShopOrder = { kind: 'booster-open', idempotencyKey: 'other-tab' };

    storage.writePending(mine);
    storage.clearPending(other); // 別タブが先に上書きしていた想定
    // clearPending(other)を呼ぶ前にmineが上書きされていないので、ここではmineが残ったまま
    expect(storage.readPending()).toEqual(mine);

    storage.writePending(other);
    storage.clearPending(mine); // 自分の注文が終わったが、既に他タブの注文で上書きされている
    expect(storage.readPending()).toEqual(other); // otherを巻き込んで消さない

    storage.clearPending(other);
    expect(storage.readPending()).toBeNull();
  });
});
