/**
 * OLG-207 Web UI: 保存済みデッキの一覧。GET /me/decks で読み込み、
 * POST /me/decks/delete で削除する（取り消せない操作なので確認ダイアログを必ず挟む）。
 * 「新しいデッキを作る」からDeckDraftへ、各行の「編集する」から既存デッキの組み替えへ進む。
 */
import { cardByPrintingId, type Card, type PrintingId } from '@bravers/engine';
import { useEffect, useState } from 'react';
import { CardFrame } from '../CardFrame';
import {
  BrowserDeckTransport,
  createBrowserDeckTransport,
  DeckTransportError,
  type SavedDeckSummary,
} from '../online/deckTransport';

type DeckTransportLike = Pick<BrowserDeckTransport, 'listDecks' | 'deleteDeck'>;

type DecksState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'empty' }
  | { kind: 'ready'; decks: SavedDeckSummary[] };

type DeleteState =
  | { kind: 'idle' }
  | { kind: 'confirming'; deck: SavedDeckSummary }
  | { kind: 'submitting'; deck: SavedDeckSummary }
  | { kind: 'failed'; message: string };

function safeCardByPrintingId(printingId: string): Card | null {
  try {
    return cardByPrintingId(printingId as PrintingId);
  } catch {
    return null;
  }
}

function decksErrorMessage(error: unknown): string {
  if (error instanceof DeckTransportError) {
    if (error.kind === 'session') return 'ログインの状態が切れました。ホームに戻ってからやり直してください。';
    if (error.kind === 'temporary') return '通信が不安定です。少し待ってからもう一度お試しください。';
  }
  return 'デッキの一覧を読み込めませんでした。';
}

function deleteErrorMessage(error: unknown): string {
  if (error instanceof DeckTransportError) {
    switch (error.kind) {
      case 'session':
        return 'ログインの状態が切れました。ホームに戻ってからやり直してください。';
      case 'version_mismatch':
        return '他の画面でこのデッキが更新されています。読み込み直してからやり直してください。';
      case 'temporary':
        return '通信が不安定です。少し待ってからもう一度お試しください。';
      default:
        return '削除に失敗しました。もう一度お試しください。';
    }
  }
  return '削除に失敗しました。もう一度お試しください。';
}

export function MyDecks({
  onBack,
  onCreateNew,
  onEdit,
  transport,
}: {
  onBack: () => void;
  onCreateNew: () => void;
  onEdit: (deck: SavedDeckSummary) => void;
  transport?: DeckTransportLike;
}) {
  const [deckTransport] = useState<DeckTransportLike>(() => transport ?? createBrowserDeckTransport());
  const [decks, setDecks] = useState<DecksState>({ kind: 'loading' });
  const [reloadNonce, setReloadNonce] = useState(0);
  const [del, setDel] = useState<DeleteState>({ kind: 'idle' });

  useEffect(() => {
    let cancelled = false;
    setDecks({ kind: 'loading' });
    const controller = new AbortController();
    void deckTransport
      .listDecks(controller.signal)
      .then((list) => {
        if (cancelled) return;
        setDecks(list.length === 0 ? { kind: 'empty' } : { kind: 'ready', decks: list });
      })
      .catch((error) => {
        if (!cancelled) setDecks({ kind: 'error', message: decksErrorMessage(error) });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [deckTransport, reloadNonce]);

  const busy = del.kind === 'submitting';

  function confirmDelete(deck: SavedDeckSummary) {
    setDel({ kind: 'submitting', deck });
    void deckTransport
      .deleteDeck(deck.deckId, deck.version)
      .then(() => {
        setDel({ kind: 'idle' });
        setReloadNonce((n) => n + 1);
      })
      .catch((error) => {
        setDel({ kind: 'failed', message: deleteErrorMessage(error) });
      });
  }

  return (
    <div className="page narrow">
      <header className="page-head">
        <button className="chip" onClick={onBack} disabled={busy}>
          ← もどる
        </button>
        <h1 style={{ fontSize: 16, margin: 0 }}>保存したデッキ</h1>
      </header>

      <div className="filter-row">
        <button className="big-btn slim" onClick={onCreateNew} disabled={busy}>
          ＋ 新しいデッキを作る
        </button>
      </div>

      {decks.kind === 'loading' && <p className="starter-status">読み込み中…</p>}

      {decks.kind === 'error' && (
        <div className="starter-status starter-status-error" role="alert">
          <p>{decks.message}</p>
          <button className="big-btn secondary" onClick={() => setReloadNonce((n) => n + 1)}>
            もう一度読み込む
          </button>
        </div>
      )}

      {decks.kind === 'empty' && (
        <p className="starter-status">
          まだ保存したデッキがありません。「新しいデッキを作る」から所持カードで組んでみましょう。
        </p>
      )}

      {decks.kind === 'ready' && (
        <div className="builder-list">
          {decks.decks.map((deck) => {
            const coverChars = deck.characterPrintingIds
              .map((id) => safeCardByPrintingId(id))
              .filter((c): c is Card => c !== null);
            return (
              <div className="builder-row has" key={deck.deckId}>
                <div className="builder-thumb">
                  {coverChars[0] ? <CardFrame card={coverChars[0]} width={46} upright /> : null}
                </div>
                <div className="builder-info">
                  <b>{deck.name}</b>
                  <span className="builder-detail">{deck.cardPrintingIds.length}枚・キャラ{deck.characterPrintingIds.length}体</span>
                </div>
                <div className="builder-count">
                  <button className="chip" onClick={() => onEdit(deck)} disabled={busy}>
                    編集する
                  </button>
                  <button
                    className="chip danger"
                    onClick={() => setDel({ kind: 'confirming', deck })}
                    disabled={busy}
                  >
                    削除
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {(del.kind === 'confirming' || del.kind === 'submitting') && (
        <div className="overlay" onClick={() => !busy && setDel({ kind: 'idle' })}>
          <div className="dialog" onClick={(e) => e.stopPropagation()}>
            <h2>「{del.deck.name}」を削除しますか？</h2>
            <p>この操作は取り消せません。デッキの中身は失われます（所持カード自体は減りません）。</p>
            <div className="dialog-btns">
              <button className="big-btn secondary" onClick={() => setDel({ kind: 'idle' })} disabled={busy}>
                やめる
              </button>
              <button className="big-btn primary" onClick={() => confirmDelete(del.deck)} disabled={busy}>
                {busy ? '削除中…' : '削除する'}
              </button>
            </div>
          </div>
        </div>
      )}

      {del.kind === 'failed' && (
        <div className="overlay">
          <div className="dialog" role="alert">
            <h2>削除できませんでした</h2>
            <p>{del.message}</p>
            <div className="dialog-btns">
              <button className="big-btn primary" onClick={() => setDel({ kind: 'idle' })}>
                閉じる
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
