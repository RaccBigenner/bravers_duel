/**
 * OLG-202 Web UI: 初回無償starterの選択画面。
 * GET /collection/starters でカタログを見せ、POST /me/starter/claim で1個だけ受け取る。
 *
 * 受け取りは1アカウント1回きりで取り消せない操作なので、確定前に必ず確認ダイアログを挟む
 * （契約: 誤操作からの復帰）。通信中/失敗時も画面を真っ白にせず、常に次の一手を示す
 * （契約: エラー時の空白防止）。
 */
import { cardByPrintingId, type Card, type PrintingId } from '@bravers/engine';
import { useEffect, useState } from 'react';
import { playSfx } from '../battle/sfx';
import { CardFrame } from '../CardFrame';
import { attributeColor, pickCoverCharacter } from '../cardAssets';
import {
  BrowserCollectionTransport,
  CollectionTransportError,
  createBrowserCollectionTransport,
  type StarterCatalogEntry,
  type StarterClaimResult,
} from '../online/collectionTransport';

type CollectionTransportLike = Pick<BrowserCollectionTransport, 'starterCatalog' | 'claimStarter'>;

type CatalogState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'empty' }
  | { kind: 'ready'; starters: StarterCatalogEntry[] };

type ClaimState =
  | { kind: 'idle' }
  | { kind: 'confirming'; starter: StarterCatalogEntry }
  | { kind: 'submitting'; starter: StarterCatalogEntry }
  | { kind: 'success'; result: StarterClaimResult }
  | { kind: 'failed'; message: string; retryable: boolean };

/** カードが見つからなくても画面を落とさない（未知のprintingIdが来ても空白にしない） */
function safeCardByPrintingId(printingId: string): Card | null {
  try {
    return cardByPrintingId(printingId as PrintingId);
  } catch {
    return null;
  }
}

function catalogErrorMessage(error: unknown): string {
  if (error instanceof CollectionTransportError) {
    if (error.kind === 'temporary') return '通信が不安定です。少し待ってからもう一度お試しください。';
    return 'スターターの一覧を読み込めませんでした。';
  }
  return 'スターターの一覧を読み込めませんでした。';
}

function claimErrorMessage(error: unknown, starters: StarterCatalogEntry[]): { message: string; retryable: boolean } {
  if (error instanceof CollectionTransportError) {
    switch (error.kind) {
      case 'session':
        return { message: 'ログインの状態が切れました。ホームに戻ってからやり直してください。', retryable: false };
      case 'already_claimed': {
        const already = starters.find((s) => s.starterId === error.claimedStarterId);
        return {
          message: already
            ? `すでに「${already.name}」を受け取っています。スターターは1アカウントにつき1個だけです。`
            : 'すでに別のスターターを受け取っています。スターターは1アカウントにつき1個だけです。',
          retryable: false,
        };
      }
      case 'not_released':
        return { message: 'このスターターは現在受け取れません。一覧を読み込み直します。', retryable: false };
      case 'not_found':
        return { message: 'このスターターは見つかりませんでした。一覧を読み込み直します。', retryable: false };
      case 'temporary':
        return { message: '通信が不安定です。少し待ってからもう一度お試しください。', retryable: true };
      default:
        return { message: '受け取りに失敗しました。もう一度お試しください。', retryable: true };
    }
  }
  return { message: '受け取りに失敗しました。もう一度お試しください。', retryable: true };
}

/** スターター1個の中身をカードごとに集計してプレビュー表示する（受け取り前に全部見られる） */
function StarterContentsPreview({ contents, total }: { contents: StarterCatalogEntry['contents']; total: number }) {
  return (
    <details className="starter-contents" open>
      <summary className="starter-contents-summary">箱を開けて中身を全部見る（全{total}枚）</summary>
      <div className="starter-contents-grid">
        {contents.map((entry) => {
          const card = safeCardByPrintingId(entry.printingId);
          return (
            <div className="starter-content-cell" key={entry.printingId}>
              {card ? <CardFrame card={card} width={64} /> : <div className="starter-content-unknown">?</div>}
              {entry.count > 1 && <span className="starter-content-count">×{entry.count}</span>}
            </div>
          );
        })}
      </div>
    </details>
  );
}

/** スターターの中身から「箱の表紙」に出すキャラクターと、そこから決める装飾色 */
function starterCover(contents: StarterCatalogEntry['contents']): { cover: Card | null; color: readonly [string, string] } {
  const cards = contents
    .map((entry) => safeCardByPrintingId(entry.printingId))
    .filter((c): c is Card => c !== null);
  const cover = pickCoverCharacter(cards);
  return { cover, color: attributeColor(cover?.attribute[0]) };
}

export function StarterSelect({
  onBack,
  onClaimed,
  transport,
}: {
  onBack: () => void;
  onClaimed?: (result: StarterClaimResult) => void;
  transport?: CollectionTransportLike;
}) {
  const [collectionTransport] = useState<CollectionTransportLike>(
    () => transport ?? createBrowserCollectionTransport(),
  );
  const [catalog, setCatalog] = useState<CatalogState>({ kind: 'loading' });
  const [claim, setClaim] = useState<ClaimState>({ kind: 'idle' });
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setCatalog({ kind: 'loading' });
    const controller = new AbortController();
    void collectionTransport
      .starterCatalog(controller.signal)
      .then((starters) => {
        if (cancelled) return;
        setCatalog(starters.length === 0 ? { kind: 'empty' } : { kind: 'ready', starters });
      })
      .catch((error) => {
        if (cancelled) return;
        setCatalog({ kind: 'error', message: catalogErrorMessage(error) });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [collectionTransport, reloadNonce]);

  const requestClaim = (starter: StarterCatalogEntry) => {
    playSfx('se_card', 0.35);
    setClaim({ kind: 'confirming', starter });
  };

  const confirmClaim = (starter: StarterCatalogEntry) => {
    setClaim({ kind: 'submitting', starter });
    const controller = new AbortController();
    void collectionTransport
      .claimStarter(starter.starterId, controller.signal)
      .then((result) => {
        playSfx('se_play', 0.45);
        setClaim({ kind: 'success', result });
        onClaimed?.(result);
      })
      .catch((error) => {
        const starters = catalog.kind === 'ready' ? catalog.starters : [];
        setClaim({ kind: 'failed', ...claimErrorMessage(error, starters) });
      });
  };

  const busy = claim.kind === 'submitting';

  return (
    <div className="page">
      <header className="toolbar">
        <h1>
          <button className="chip" onClick={onBack} style={{ marginRight: 10 }} disabled={busy}>
            ← ホーム
          </button>
          はじめてのスターターを選ぶ
        </h1>
        <p className="starter-lead">
          気に入った戦い方を1つ選んでください。中身は受け取る前に全部見られます。受け取れるのは最初の1個だけです。
        </p>
      </header>

      <main className="starter-main">
        {catalog.kind === 'loading' && <p className="starter-status">読み込み中…</p>}

        {catalog.kind === 'error' && (
          <div className="starter-status starter-status-error" role="alert">
            <p>{catalog.message}</p>
            <button className="big-btn secondary" onClick={() => setReloadNonce((n) => n + 1)}>
              もう一度読み込む
            </button>
          </div>
        )}

        {catalog.kind === 'empty' && (
          <p className="starter-status">
            現在選べるスターターがありません。しばらくしてからもう一度確認してください。
          </p>
        )}

        {catalog.kind === 'ready' && (
          <div className="starter-grid">
            {catalog.starters.map((starter, i) => {
              const total = starter.contents.reduce((sum, c) => sum + c.count, 0);
              const { cover, color } = starterCover(starter.contents);
              const [accent, accentDark] = color;
              return (
                <div
                  className="starter-box"
                  key={starter.starterId}
                  style={
                    {
                      animationDelay: `${i * 70}ms`,
                      '--box-accent': accent,
                      '--box-accent-dark': accentDark,
                    } as React.CSSProperties
                  }
                >
                  <div className="starter-box-case">
                    <div className="starter-box-art">
                      {cover ? (
                        <CardFrame card={cover} width={132} />
                      ) : (
                        <div className="starter-content-unknown">?</div>
                      )}
                    </div>
                    <div className="starter-box-plate">
                      <h2 className="starter-name">{starter.name}</h2>
                      <p className="starter-playstyle">{starter.playstyle}</p>
                      <p className="starter-summary">{starter.summary}</p>
                    </div>
                  </div>

                  <StarterContentsPreview contents={starter.contents} total={total} />

                  <button
                    className="big-btn primary starter-select-btn"
                    onClick={() => requestClaim(starter)}
                    disabled={busy}
                  >
                    これに決める
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </main>

      {(claim.kind === 'confirming' || claim.kind === 'submitting') && (
        <div className="overlay" onClick={() => !busy && setClaim({ kind: 'idle' })}>
          <div className="dialog" onClick={(e) => e.stopPropagation()}>
            <h2>「{claim.starter.name}」に決めますか？</h2>
            <p>受け取れるスターターは最初の1個だけです。後から別のものには変更できません。</p>
            <div className="dialog-btns">
              <button
                className="big-btn secondary"
                onClick={() => setClaim({ kind: 'idle' })}
                disabled={busy}
              >
                やめる
              </button>
              <button
                className="big-btn primary"
                onClick={() => confirmClaim(claim.starter)}
                disabled={busy}
              >
                {busy ? '受け取り中…' : 'これに決める'}
              </button>
            </div>
          </div>
        </div>
      )}

      {claim.kind === 'success' && (
        <div className="overlay">
          <div className="dialog">
            <h2>受け取りました！</h2>
            <p>{claim.result.instanceIds.length}枚のカードがコレクションに加わりました。</p>
            <div className="dialog-btns">
              <button className="big-btn primary" onClick={onBack}>
                ホームへ戻る
              </button>
            </div>
          </div>
        </div>
      )}

      {claim.kind === 'failed' && (
        <div className="overlay">
          <div className="dialog" role="alert">
            <h2>受け取れませんでした</h2>
            <p>{claim.message}</p>
            <div className="dialog-btns">
              {claim.retryable ? (
                <button className="big-btn primary" onClick={() => setClaim({ kind: 'idle' })}>
                  もう一度選ぶ
                </button>
              ) : (
                <button className="big-btn primary" onClick={onBack}>
                  ホームへ戻る
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
