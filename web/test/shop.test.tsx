import { ALL_CARDS } from '@bravers/engine';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it } from 'vitest';
import { Shop } from '../src/pages/Shop';
import { ShopTransportError, type ShopOrderResult } from '../src/online/shopTransport';
import type { OwnedCardEntry } from '../src/online/deckTransport';

// 全144枚の先頭(最初のC/UCカード)は毎テストで安定して同じカードを掴めるよう、
// 実際のカードマスタから拾う(printingIdをハードコードして固定マスタに依存し過ぎない)。
const FIRST_CARD = [...ALL_CARDS].sort((a, b) => (a.code < b.code ? -1 : 1))[0]!;

class FakeShopTransport {
  buyImpl: (printingId: string) => Promise<ShopOrderResult> = async (printingId) => ({
    kind: 'npc-market-buy',
    instanceId: 'i-buy-1',
    priceBp: 15,
    balanceAfter: 985,
  });
  sellImpl: (printingId: string) => Promise<ShopOrderResult> = async (printingId) => ({
    kind: 'npc-buyback-sell',
    instanceId: 'i-sell-1',
    priceBp: 4,
    balanceAfter: 1004,
  });
  buyCalls: string[] = [];
  sellCalls: string[] = [];
  buyCard(printingId: string) {
    this.buyCalls.push(printingId);
    return this.buyImpl(printingId);
  }
  sellCard(printingId: string) {
    this.sellCalls.push(printingId);
    return this.sellImpl(printingId);
  }
}

class FakeOwnedTransport {
  entries: OwnedCardEntry[] = [];
  async listOwnedCards(): Promise<OwnedCardEntry[]> {
    return this.entries;
  }
}

function button(renderer: ReactTestRenderer, text: string) {
  const found = renderer.root.findAll(
    (node) => node.type === 'button' && JSON.stringify(node.props.children).includes(text),
  );
  if (found.length === 0) throw new Error(`button "${text}" not found`);
  return found[0]!;
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('OLG-211: Shop', () => {
  let renderer: ReactTestRenderer | null = null;

  afterEach(() => {
    act(() => {
      renderer?.unmount();
    });
    renderer = null;
  });

  it('所持0枚のカードは売るボタンを無効にする(サーバー往復前のUX先回り)', async () => {
    const shop = new FakeShopTransport();
    const owned = new FakeOwnedTransport(); // 何も所持していない
    act(() => {
      renderer = create(<Shop onBack={() => undefined} shopTransport={shop} ownedTransport={owned} />);
    });
    await flush();

    const sellButtons = renderer!.root.findAll(
      (node) => node.type === 'button' && JSON.stringify(node.props.children).includes('売る'),
    );
    expect(sellButtons.length).toBeGreaterThan(0);
    expect(sellButtons.every((b) => b.props.disabled === true)).toBe(true);
  });

  it('所持しているカードは売るボタンが有効になる', async () => {
    const shop = new FakeShopTransport();
    const owned = new FakeOwnedTransport();
    owned.entries = [{ printingId: FIRST_CARD.printingId, count: 2 }];
    act(() => {
      renderer = create(<Shop onBack={() => undefined} shopTransport={shop} ownedTransport={owned} />);
    });
    await flush();

    const sellButtons = renderer!.root.findAll(
      (node) => node.type === 'button' && JSON.stringify(node.props.children).includes('売る'),
    );
    expect(sellButtons.some((b) => b.props.disabled === false)).toBe(true);
  });

  it('買う→確認ダイアログ→確定でbuyCardを呼び、結果を表示する', async () => {
    const shop = new FakeShopTransport();
    const owned = new FakeOwnedTransport();
    act(() => {
      renderer = create(<Shop onBack={() => undefined} shopTransport={shop} ownedTransport={owned} />);
    });
    await flush();

    const buyButtons = renderer!.root.findAll(
      (node) => node.type === 'button' && JSON.stringify(node.props.children).includes('買う'),
    );
    act(() => {
      buyButtons[0]!.props.onClick();
    });
    // 確認ダイアログが出て、まだ送信されていない
    expect(shop.buyCalls).toHaveLength(0);
    expect(button(renderer!, '購入する')).toBeTruthy();

    act(() => {
      button(renderer!, '購入する').props.onClick();
    });
    await flush();

    expect(shop.buyCalls).toHaveLength(1);
    expect(button(renderer!, '閉じる')).toBeTruthy();
  });

  it('確認ダイアログの「やめる」は送信しない', async () => {
    const shop = new FakeShopTransport();
    const owned = new FakeOwnedTransport();
    act(() => {
      renderer = create(<Shop onBack={() => undefined} shopTransport={shop} ownedTransport={owned} />);
    });
    await flush();

    const buyButtons = renderer!.root.findAll(
      (node) => node.type === 'button' && JSON.stringify(node.props.children).includes('買う'),
    );
    act(() => {
      buyButtons[0]!.props.onClick();
    });
    act(() => {
      button(renderer!, 'やめる').props.onClick();
    });
    await flush();

    expect(shop.buyCalls).toHaveLength(0);
  });

  it('在庫不足エラー(no_stock)は専用の文言を表示する', async () => {
    const shop = new FakeShopTransport();
    shop.buyImpl = async () => {
      throw new ShopTransportError('no_stock', 409);
    };
    const owned = new FakeOwnedTransport();
    act(() => {
      renderer = create(<Shop onBack={() => undefined} shopTransport={shop} ownedTransport={owned} />);
    });
    await flush();

    const buyButtons = renderer!.root.findAll(
      (node) => node.type === 'button' && JSON.stringify(node.props.children).includes('買う'),
    );
    act(() => {
      buyButtons[0]!.props.onClick();
    });
    act(() => {
      button(renderer!, '購入する').props.onClick();
    });
    await flush();

    const messages = renderer!.root.findAll(
      (node) => typeof node.type === 'string' && node.children.some((c) => typeof c === 'string' && c.includes('在庫不足')),
    );
    expect(messages.length).toBeGreaterThan(0);
  });
});
