/**
 * OLG-207 Web UI: 所持カードからデッキを組んで保存する画面。
 * GET /me/cards で「今すぐ使える所持カード」だけを候補にし、POST /me/decks（新規）・
 * POST /me/decks/update（既存の組み替え）で保存する。
 *
 * オフライン用のDeckBuilder.tsx（全144枚が候補・JSONコピー/ファイル保存のみ）とは別画面にした。
 * 所持していないカードは選べない・保存はサーバーが合法性と所持数を必ず検査し直す
 * （契約: サーバー確定を唯一の正とする）。通信中/失敗時も画面を空白にしない
 * （契約: エラー時の空白防止）。
 */
import {
  DECK_SIZE,
  MAX_CHARACTERS,
  MAX_COPIES_PER_CARD,
  cardByPrintingId,
  containsAll,
  deckProblems,
  type Card,
  type CharacterCard,
  type DeckList,
  type PrintingId,
  type SkillCard,
} from '@bravers/engine';
import { useEffect, useMemo, useState } from 'react';
import { CardFrame } from '../CardFrame';
import { IMG } from '../cardAssets';
import {
  BrowserDeckTransport,
  createBrowserDeckTransport,
  DeckTransportError,
  type OwnedCardEntry,
  type SavedDeckSummary,
} from '../online/deckTransport';

type DeckTransportLike = Pick<BrowserDeckTransport, 'listOwnedCards' | 'createDeck' | 'updateDeck'>;

type OwnedState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; cards: OwnedCardEntry[] };

type SaveState =
  | { kind: 'idle' }
  | { kind: 'submitting' }
  | { kind: 'success'; deckId: string }
  | { kind: 'failed'; message: string };

/** カードが見つからなくても画面を落とさない(未知のprintingIdが来ても空白にしない) */
function safeCardByPrintingId(printingId: string): Card | null {
  try {
    return cardByPrintingId(printingId as PrintingId);
  } catch {
    return null;
  }
}

function ownedErrorMessage(error: unknown): string {
  if (error instanceof DeckTransportError) {
    if (error.kind === 'session') return 'ログインの状態が切れました。ホームに戻ってからやり直してください。';
    if (error.kind === 'temporary') return '通信が不安定です。少し待ってからもう一度お試しください。';
  }
  return '所持カードを読み込めませんでした。';
}

function saveErrorMessage(error: unknown): string {
  if (error instanceof DeckTransportError) {
    switch (error.kind) {
      case 'session':
        return 'ログインの状態が切れました。ホームに戻ってからやり直してください。';
      case 'illegal':
        return 'このデッキはルールに合っていません。上のエラーを直してから保存してください。';
      case 'not_owned':
        return '所持していないカードが含まれています。読み込み直してから組み直してください。';
      case 'not_found':
        return 'このデッキは既に見つかりません(削除された可能性があります)。一覧に戻ってやり直してください。';
      case 'version_mismatch':
        return '他の画面でこのデッキが更新されています。一覧に戻って読み込み直してください。';
      case 'temporary':
        return '通信が不安定です。少し待ってからもう一度お試しください。';
      default:
        return '保存に失敗しました。もう一度お試しください。';
    }
  }
  return '保存に失敗しました。もう一度お試しください。';
}

const TYPE_CHIPS = [
  { key: 'skill', label: 'スキル' },
  { key: 'character', label: 'キャラ' },
  { key: 'equipment', label: '装備' },
  { key: 'field', label: 'フィールド' },
] as const;

function AttrIcons({ attrs }: { attrs: readonly string[] }) {
  if (attrs.length === 0) return <>なし</>;
  return (
    <span className="attr-inline">
      {attrs.map((a, i) => (
        <img key={i} src={IMG(a)} alt={a} title={`属性: ${a}`} />
      ))}
    </span>
  );
}

export function DeckDraft({
  existing,
  onBack,
  onSaved,
  transport,
}: {
  /** 既存デッキの組み替え。省略時は新規作成 */
  existing?: SavedDeckSummary | null;
  onBack: () => void;
  onSaved?: (result: { deckId: string; version: number }) => void;
  transport?: DeckTransportLike;
}) {
  const [deckTransport] = useState<DeckTransportLike>(() => transport ?? createBrowserDeckTransport());
  const [owned, setOwned] = useState<OwnedState>({ kind: 'loading' });
  const [reloadNonce, setReloadNonce] = useState(0);
  const [name, setName] = useState(existing?.name ?? 'マイデッキ');
  const [chars, setChars] = useState<string[]>(existing?.characterPrintingIds ?? []);
  const [counts, setCounts] = useState<Map<string, number>>(() => {
    const m = new Map<string, number>();
    for (const id of existing?.cardPrintingIds ?? []) m.set(id, (m.get(id) ?? 0) + 1);
    return m;
  });
  const [tab, setTab] = useState<'chars' | 'cards'>(chars.length === 0 ? 'chars' : 'cards');
  const [typeFilter, setTypeFilter] = useState<string | null>(null);
  const [onlyUsable, setOnlyUsable] = useState(false);
  const [query, setQuery] = useState('');
  const [zoom, setZoom] = useState<Card | null>(null);
  const [save, setSave] = useState<SaveState>({ kind: 'idle' });

  useEffect(() => {
    let cancelled = false;
    setOwned({ kind: 'loading' });
    const controller = new AbortController();
    void deckTransport
      .listOwnedCards(controller.signal)
      .then((cards) => {
        if (!cancelled) setOwned({ kind: 'ready', cards });
      })
      .catch((error) => {
        if (!cancelled) setOwned({ kind: 'error', message: ownedErrorMessage(error) });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [deckTransport, reloadNonce]);

  const ownedCards = owned.kind === 'ready' ? owned.cards : [];
  const ownedByPrinting = useMemo(
    () => new Map(ownedCards.map((entry) => [entry.printingId, entry.count])),
    [ownedCards],
  );
  const poolCards = useMemo(
    () => ownedCards.map((entry) => safeCardByPrintingId(entry.printingId)).filter((c): c is Card => c !== null),
    [ownedCards],
  );
  const allChars = useMemo(
    () => poolCards.filter((c): c is CharacterCard => c.type === 'character'),
    [poolCards],
  );
  const teamAttrs = useMemo(
    () => chars.map((printingId) => (safeCardByPrintingId(printingId) as CharacterCard | null)?.attribute ?? []),
    [chars],
  );

  const slotsUsed = chars.reduce((n, printingId) => {
    const card = safeCardByPrintingId(printingId) as CharacterCard | null;
    return n + (card?.size === 'legendaryLarge' ? 2 : 1);
  }, 0);
  const cardIds = useMemo(() => {
    const list: string[] = [];
    counts.forEach((n, id) => {
      for (let i = 0; i < n; i++) list.push(id);
    });
    return list;
  }, [counts]);
  const total = cardIds.length;
  const deck: DeckList = { characterIds: chars, cardIds };
  const problems = deckProblems(deck);

  const oracleTotals = useMemo(() => {
    const totals = new Map<string, number>();
    counts.forEach((n, printingId) => {
      const card = safeCardByPrintingId(printingId);
      if (!card) return;
      totals.set(card.oracleId, (totals.get(card.oracleId) ?? 0) + n);
    });
    return totals;
  }, [counts]);

  const typeCounts = useMemo(() => {
    const t = { attack: 0, guard: 0, support: 0, heal: 0, character: 0, equipment: 0, field: 0 };
    for (const printingId of cardIds) {
      const c = safeCardByPrintingId(printingId);
      if (!c) continue;
      if (c.type === 'skill') t[c.valueType]++;
      else t[c.type]++;
    }
    return t;
  }, [cardIds]);

  function toggleChar(c: CharacterCard) {
    const sameOracleIndex = chars.findIndex(
      (printingId) => safeCardByPrintingId(printingId)?.oracleId === c.oracleId,
    );
    if (sameOracleIndex >= 0) {
      if (chars[sameOracleIndex] === c.printingId) {
        setChars(chars.filter((_, i) => i !== sameOracleIndex));
      } else {
        setChars(chars.map((printingId, i) => (i === sameOracleIndex ? c.printingId : printingId)));
      }
      return;
    }
    const need = c.size === 'legendaryLarge' ? 2 : 1;
    if (slotsUsed + need > MAX_CHARACTERS) return;
    setChars([...chars, c.printingId]);
  }

  function changeCount(printingId: string, delta: number) {
    setCounts((prev) => {
      const card = safeCardByPrintingId(printingId);
      if (!card) return prev;
      const ownedCount = ownedByPrinting.get(printingId) ?? 0;
      let oracleTotal = 0;
      let deckTotal = 0;
      prev.forEach((count, existingPrintingId) => {
        deckTotal += count;
        if (safeCardByPrintingId(existingPrintingId)?.oracleId === card.oracleId) oracleTotal += count;
      });
      if (delta > 0 && (deckTotal >= DECK_SIZE || oracleTotal >= MAX_COPIES_PER_CARD)) return prev;

      const next = new Map(prev);
      const current = next.get(printingId) ?? 0;
      const maxByRule = current + Math.max(0, MAX_COPIES_PER_CARD - oracleTotal);
      const maxForThisPrinting = Math.min(maxByRule, ownedCount);
      const n = Math.max(0, Math.min(maxForThisPrinting, current + delta));
      if (n === 0) next.delete(printingId);
      else next.set(printingId, n);
      return next;
    });
  }

  const usableBySomeone = (card: Card): boolean => {
    if (card.type !== 'skill') return true;
    return teamAttrs.some((attrs) => containsAll(attrs, (card as SkillCard).conditionAttribute));
  };

  const cardPool = useMemo(() => {
    return poolCards.filter((c) => {
      if (typeFilter && c.type !== typeFilter) return false;
      if (onlyUsable && !usableBySomeone(c)) return false;
      if (query && !c.name.includes(query) && !c.effectText.includes(query)) return false;
      return true;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [poolCards, typeFilter, onlyUsable, query, chars]);

  const printingCountByOracle = useMemo(() => {
    const totals = new Map<string, number>();
    for (const card of poolCards) totals.set(card.oracleId, (totals.get(card.oracleId) ?? 0) + 1);
    return totals;
  }, [poolCards]);

  const busy = save.kind === 'submitting';
  const canSave = problems.length === 0 && !busy && name.trim().length > 0;

  function doSave() {
    if (!canSave) return;
    setSave({ kind: 'submitting' });
    const draft = { name: name || 'マイデッキ', characterPrintingIds: chars, cardPrintingIds: cardIds };
    const request = existing
      ? deckTransport.updateDeck(existing.deckId, existing.version, draft)
      : deckTransport.createDeck(draft, crypto.randomUUID());
    void request
      .then((outcome) => {
        setSave({ kind: 'success', deckId: outcome.deckId });
        onSaved?.({ deckId: outcome.deckId, version: outcome.version });
      })
      .catch((error) => {
        setSave({ kind: 'failed', message: saveErrorMessage(error) });
      });
  }

  return (
    <div className="page narrow builder">
      <header className="page-head">
        <button className="chip" onClick={onBack} disabled={busy}>
          ← もどる
        </button>
        <input
          className="deck-name-input"
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={20}
          disabled={busy}
        />
      </header>

      {owned.kind === 'loading' && <p className="starter-status">所持カードを読み込み中…</p>}

      {owned.kind === 'error' && (
        <div className="starter-status starter-status-error" role="alert">
          <p>{owned.message}</p>
          <button className="big-btn secondary" onClick={() => setReloadNonce((n) => n + 1)}>
            もう一度読み込む
          </button>
        </div>
      )}

      {owned.kind === 'ready' && ownedCards.length === 0 && (
        <p className="starter-status">
          まだ所持しているカードがありません。ショップやNPC戦でカードを手に入れてから組んでください。
        </p>
      )}

      {owned.kind === 'ready' && ownedCards.length > 0 && (
        <>
          <div className="filter-row">
            <button className={tab === 'chars' ? 'chip on' : 'chip'} onClick={() => setTab('chars')}>
              キャラクター（枠 {slotsUsed}/{MAX_CHARACTERS}）
            </button>
            <button className={tab === 'cards' ? 'chip on' : 'chip'} onClick={() => setTab('cards')}>
              デッキ（{total}/{DECK_SIZE}枚）
            </button>
          </div>

          {tab === 'chars' && (
            <>
              <p className="builder-hint">
                所持しているキャラクターから3枠ちょうど選ぼう（大型は2枠）
              </p>
              <div className="char-grid">
                {allChars.map((c) => {
                  const idx = chars.indexOf(c.printingId);
                  const sameOracleIndex = chars.findIndex(
                    (printingId) => safeCardByPrintingId(printingId)?.oracleId === c.oracleId,
                  );
                  return (
                    <div
                      key={c.printingId}
                      className={`char-pick ${idx >= 0 ? 'on' : ''}`}
                      onClick={() => toggleChar(c)}
                      title={idx >= 0 ? '選択を外す' : sameOracleIndex >= 0 ? 'この収録へ差し替える' : undefined}
                    >
                      <CardFrame card={c} width={88} upright />
                      {idx >= 0 && <span className="pick-order">{idx + 1}</span>}
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {tab === 'cards' && (
            <>
              <div className="filter-row">
                {TYPE_CHIPS.map((t) => (
                  <button
                    key={t.key}
                    className={typeFilter === t.key ? 'chip on' : 'chip'}
                    onClick={() => setTypeFilter(typeFilter === t.key ? null : t.key)}
                  >
                    {t.label}
                  </button>
                ))}
                <button className={onlyUsable ? 'chip on' : 'chip'} onClick={() => setOnlyUsable(!onlyUsable)}>
                  使える
                </button>
              </div>
              <div className="filter-row">
                <input
                  className="search"
                  placeholder="名前・効果で検索"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <span className="count">
                  攻{typeCounts.attack} 守{typeCounts.guard} 補{typeCounts.support} 回{typeCounts.heal} キ
                  {typeCounts.character} 装{typeCounts.equipment} 場{typeCounts.field}
                </span>
              </div>
              <div className="builder-list">
                {cardPool.map((c) => {
                  const n = counts.get(c.printingId) ?? 0;
                  const oracleTotal = oracleTotals.get(c.oracleId) ?? 0;
                  const ownedCount = ownedByPrinting.get(c.printingId) ?? 0;
                  const hasOtherPrintings = (printingCountByOracle.get(c.oracleId) ?? 0) > 1;
                  return (
                    <div key={c.printingId} className={`builder-row ${n > 0 ? 'has' : ''}`}>
                      <div className="builder-thumb" onClick={() => setZoom(c)}>
                        <CardFrame card={c} width={46} upright />
                      </div>
                      <div className="builder-info" onClick={() => setZoom(c)}>
                        <b>{c.name}</b>
                        <span className="builder-detail">
                          {c.type === 'skill' && (
                            <>
                              {c.valueType === 'support'
                                ? `${c.valueType.toUpperCase()}・コスト${c.costAp}・条件`
                                : `${c.valueType.toUpperCase()}・コスト${c.costAp}・値${c.baseValue}・条件`}
                              <AttrIcons attrs={c.conditionAttribute} />
                            </>
                          )}
                          {c.type === 'character' && (
                            <>
                              {`キャラ・HP${c.hp}・属性`}
                              <AttrIcons attrs={c.attribute} />
                            </>
                          )}
                          {c.type === 'equipment' && (
                            <>
                              装備・属性付与
                              <AttrIcons attrs={c.addAttribute} />
                            </>
                          )}
                          {c.type === 'field' && 'フィールド'}
                          {` ・所持${ownedCount}枚`}
                          {hasOtherPrintings && `・同名合計${oracleTotal}/${MAX_COPIES_PER_CARD}`}
                        </span>
                      </div>
                      <div className="builder-count">
                        <button className="chip small" onClick={() => changeCount(c.printingId, -1)} disabled={n === 0}>
                          −
                        </button>
                        <b className={n > 0 ? 'gold' : ''}>{n}</b>
                        <button
                          className="chip small"
                          onClick={() => changeCount(c.printingId, 1)}
                          disabled={oracleTotal >= MAX_COPIES_PER_CARD || total >= DECK_SIZE || n >= ownedCount}
                          title={
                            n >= ownedCount
                              ? `所持している${ownedCount}枚まで`
                              : oracleTotal >= MAX_COPIES_PER_CARD
                                ? `収録違いを合わせて${MAX_COPIES_PER_CARD}枚まで`
                                : undefined
                          }
                        >
                          ＋
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          <div className="builder-footer">
            {problems.length > 0 ? (
              <p className="error">{problems[0]}</p>
            ) : (
              <p className="ok">✔ ルールOK！保存できます</p>
            )}
            <div className="dialog-btns">
              <button className="big-btn slim" disabled={!canSave} onClick={doSave}>
                {busy ? '保存中…' : existing ? 'このデッキを更新する' : 'このデッキを保存する'}
              </button>
            </div>
          </div>
        </>
      )}

      {zoom && (
        <div className="overlay preview" onClick={() => setZoom(null)}>
          <div className="preview-inner" onClick={(e) => e.stopPropagation()}>
            <CardFrame card={zoom} width={Math.min(300, Math.max(230, window.innerWidth * 0.72))} upright />
            <button className="chip" onClick={() => setZoom(null)}>
              とじる
            </button>
          </div>
        </div>
      )}

      {save.kind === 'success' && (
        <div className="overlay">
          <div className="dialog">
            <h2>保存しました！</h2>
            <p>「{name}」を保存しました。デッキ一覧からいつでも使えます。</p>
            <div className="dialog-btns">
              <button className="big-btn primary" onClick={onBack}>
                デッキ一覧へ戻る
              </button>
            </div>
          </div>
        </div>
      )}

      {save.kind === 'failed' && (
        <div className="overlay">
          <div className="dialog" role="alert">
            <h2>保存できませんでした</h2>
            <p>{save.message}</p>
            <div className="dialog-btns">
              <button className="big-btn primary" onClick={() => setSave({ kind: 'idle' })}>
                もう一度試す
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
