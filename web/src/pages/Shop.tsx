/**
 * OLG-211 Web UI: NPCシングル市場の売買画面。
 *
 * 固定価格期(P2)は価格・レアリティがカードマスタから決まるだけの純粋関数
 * (@bravers/engine の npcMarketPurchaseQuoteForPrinting/npcBuybackQuoteForPrinting)なので、
 * 一覧表示のために在庫数を取りに行くGETは持たない。在庫の有無はボタンを押した瞬間に
 * server/src/http/shopController.ts(POST /me/cards/buy・/me/cards/sell)への実際の注文で
 * 確定させ、NPC_MARKET_NO_STOCK等のエラーをその場で文言に変換して見せる
 * (「在庫不足・カード買取中」はここでは反応的に出す。動的価格化(G8)以降で
 * 買取価格が基準を上回る時の「買取強化中」表示を追加する)。
 *
 * 所持数はデッキ編成(OLG-207)と同じ GET /me/cards を使い回し、0枚のカードは
 * 売るボタンを最初から押せなくする(サーバー側の最終判定はNPC_BUYBACK_NO_SELLABLE_INSTANCE
 * がfail closedで確定する。ここでの無効化はUXの先回りに過ぎない)。
 */
import {
  ALL_CARDS,
  RARITIES,
  npcBuybackQuoteForPrinting,
  npcMarketPurchaseQuoteForPrinting,
  type Card,
} from '@bravers/engine';
import { useEffect, useMemo, useState } from 'react';
import { CardFrame } from '../CardFrame';
import {
  BrowserDeckTransport,
  createBrowserDeckTransport,
} from '../online/deckTransport';
import {
  BrowserShopTransport,
  createBrowserShopTransport,
  ShopTransportError,
} from '../online/shopTransport';

type ShopTransportLike = Pick<BrowserShopTransport, 'buyCard' | 'sellCard'>;
type OwnedTransportLike = Pick<BrowserDeckTransport, 'listOwnedCards'>;

type Mode = 'buy' | 'sell';

type OwnedState = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; counts: Map<string, number> };

type Confirming = { card: Card; mode: Mode };

type ActionState =
  | { kind: 'idle' }
  | { kind: 'busy'; card: Card; mode: Mode }
  | { kind: 'succeeded'; card: Card; mode: Mode; priceBp: number; balanceAfter: number }
  | { kind: 'failed'; card: Card; mode: Mode; message: string };

function actionErrorMessage(error: unknown): string {
  if (error instanceof ShopTransportError) {
    switch (error.kind) {
      case 'session':
        return 'ログインの状態が切れました。ホームに戻ってからやり直してください。';
      case 'not_found':
        return 'このカードは現在ショップの対象外です。';
      case 'insufficient_balance':
        return `BPが足りません(現在の残高: ${error.balance ?? 0} BP)。`;
      case 'no_stock':
        return '在庫不足・カード買取中です。しばらくしてからもう一度お試しください。';
      case 'no_sellable_instance':
        return '売却できる個体を所持していません。';
      case 'oracle_cap_exceeded':
        return '同じカードの取引上限に達しました。日をあらためてお試しください。';
      case 'daily_cap_exceeded':
        return '本日の取引上限に達しました。日をあらためてお試しください。';
      case 'contended':
        return '混み合っています。もう一度お試しください。';
      case 'temporary':
        return '通信が不安定です。少し待ってからもう一度お試しください。';
      default:
        return '処理に失敗しました。もう一度お試しください。';
    }
  }
  return '処理に失敗しました。もう一度お試しください。';
}

function safeQuote(card: Card): { buyPriceBp: number; sellPriceBp: number } | null {
  try {
    return {
      buyPriceBp: npcMarketPurchaseQuoteForPrinting(card.printingId).priceBp,
      sellPriceBp: npcBuybackQuoteForPrinting(card.printingId).priceBp,
    };
  } catch {
    return null; // 未公開カード等、価格表に無いprintingId
  }
}

export function Shop({
  onBack,
  shopTransport,
  ownedTransport,
}: {
  onBack: () => void;
  shopTransport?: ShopTransportLike;
  ownedTransport?: OwnedTransportLike;
}) {
  const [shop] = useState<ShopTransportLike>(() => shopTransport ?? createBrowserShopTransport());
  const [owned] = useState<OwnedTransportLike>(() => ownedTransport ?? createBrowserDeckTransport());
  const [ownedState, setOwnedState] = useState<OwnedState>({ kind: 'loading' });
  const [reloadNonce, setReloadNonce] = useState(0);
  const [rarities, setRarities] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState('');
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  const [action, setAction] = useState<ActionState>({ kind: 'idle' });

  useEffect(() => {
    let cancelled = false;
    setOwnedState({ kind: 'loading' });
    const controller = new AbortController();
    void owned
      .listOwnedCards(controller.signal)
      .then((list) => {
        if (cancelled) return;
        const counts = new Map<string, number>();
        for (const entry of list) counts.set(entry.printingId, entry.count);
        setOwnedState({ kind: 'ready', counts });
      })
      .catch(() => {
        if (!cancelled) setOwnedState({ kind: 'error' });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [owned, reloadNonce]);

  const cards = useMemo(() => {
    const list = ALL_CARDS.filter((c) => {
      if (rarities.size > 0 && !rarities.has(c.rarity)) return false;
      if (query !== '' && !c.name.includes(query) && !c.printingId.includes(query)) return false;
      return safeQuote(c) !== null;
    });
    return [...list].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  }, [rarities, query]);

  const toggleRarity = (key: string) => {
    const next = new Set(rarities);
    next.has(key) ? next.delete(key) : next.add(key);
    setRarities(next);
  };

  const busy = action.kind === 'busy';

  function runConfirmed() {
    if (!confirming) return;
    const { card, mode } = confirming;
    setConfirming(null);
    setAction({ kind: 'busy', card, mode });
    const promise = mode === 'buy' ? shop.buyCard(card.printingId) : shop.sellCard(card.printingId);
    void promise
      .then((result) => {
        if (result.kind !== 'npc-market-buy' && result.kind !== 'npc-buyback-sell') return; // 型上到達しない
        setAction({ kind: 'succeeded', card, mode, priceBp: result.priceBp, balanceAfter: result.balanceAfter });
        setReloadNonce((n) => n + 1); // 所持数を反映し直す
      })
      .catch((error) => {
        setAction({ kind: 'failed', card, mode, message: actionErrorMessage(error) });
      });
  }

  return (
    <div className="page">
      <header className="toolbar">
        <h1>
          <button className="chip" onClick={onBack} style={{ marginRight: 10 }} disabled={busy}>
            ← ホーム
          </button>
          NPCシングルカード店
        </h1>

        <div className="filter-row">
          <span className="filter-label">レアリティ</span>
          {RARITIES.map((r) => (
            <button key={r} className={rarities.has(r) ? 'chip on' : 'chip'} onClick={() => toggleRarity(r)}>
              {r}
            </button>
          ))}
        </div>

        <div className="filter-row">
          <input
            className="search"
            placeholder="名前・IDで検索"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <span className="count">{cards.length} 枚</span>
        </div>
      </header>

      {ownedState.kind === 'error' && (
        <p className="starter-status starter-status-error" role="alert">
          所持カード数を読み込めませんでした。売却の可否が正しく表示されない場合があります。
        </p>
      )}

      <main className="gallery">
        {cards.map((card) => {
          const quote = safeQuote(card);
          if (!quote) return null;
          const ownedCount = ownedState.kind === 'ready' ? (ownedState.counts.get(card.printingId) ?? 0) : 0;
          const sellDisabled = busy || ownedState.kind !== 'ready' || ownedCount === 0;
          return (
            <div key={card.printingId} className="cell">
              <CardFrame card={card} width={200} />
              <div className="cell-caption">{card.printingId}</div>
              <div className="cell-caption">所持: {ownedState.kind === 'ready' ? ownedCount : '…'} 枚</div>
              <div className="filter-row" style={{ marginTop: 4 }}>
                <button
                  className="chip"
                  disabled={busy}
                  onClick={() => setConfirming({ card, mode: 'buy' })}
                >
                  買う {quote.buyPriceBp} BP
                </button>
                <button
                  className="chip"
                  disabled={sellDisabled}
                  onClick={() => setConfirming({ card, mode: 'sell' })}
                >
                  売る {quote.sellPriceBp} BP
                </button>
              </div>
            </div>
          );
        })}
      </main>

      {confirming && (
        <div className="overlay" onClick={() => setConfirming(null)}>
          <div className="dialog" onClick={(e) => e.stopPropagation()}>
            <h2>
              {confirming.card.name}を{confirming.mode === 'buy' ? '購入' : '売却'}しますか？
            </h2>
            <p>
              {confirming.mode === 'buy'
                ? `${npcMarketPurchaseQuoteForPrinting(confirming.card.printingId).priceBp} BPで1枚購入します。`
                : `${npcBuybackQuoteForPrinting(confirming.card.printingId).priceBp} BPで1枚売却します。この操作は取り消せません。`}
            </p>
            <div className="dialog-btns">
              <button className="big-btn secondary" onClick={() => setConfirming(null)}>
                やめる
              </button>
              <button className="big-btn primary" onClick={runConfirmed}>
                {confirming.mode === 'buy' ? '購入する' : '売却する'}
              </button>
            </div>
          </div>
        </div>
      )}

      {(action.kind === 'succeeded' || action.kind === 'failed') && (
        <div className="overlay">
          <div className="dialog" role={action.kind === 'failed' ? 'alert' : undefined}>
            {action.kind === 'succeeded' ? (
              <>
                <h2>{action.mode === 'buy' ? '購入しました' : '売却しました'}</h2>
                <p>
                  {action.card.name}を{action.priceBp} BPで{action.mode === 'buy' ? '購入' : '売却'}しました。
                  残高: {action.balanceAfter} BP
                </p>
              </>
            ) : (
              <>
                <h2>{action.mode === 'buy' ? '購入できませんでした' : '売却できませんでした'}</h2>
                <p>{action.message}</p>
              </>
            )}
            <div className="dialog-btns">
              <button className="big-btn primary" onClick={() => setAction({ kind: 'idle' })}>
                閉じる
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
