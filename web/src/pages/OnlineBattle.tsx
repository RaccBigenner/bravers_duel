import type {
  MatchAction,
  MatchPlayerProjection,
  MatchPublicCardProjection,
  MatchViewerEvent,
} from '@bravers/protocol';
import { cardByPrintingId, type Card } from '@bravers/engine';
import { useEffect, useMemo, useRef, useState } from 'react';
import { CardFrame } from '../CardFrame';
import { Formation, StatusBadges, ZoneCol } from '../battle/BoardParts';
import '../battle.css';
import { computeKoShown, projectionToDisplayState } from '../online/battleDisplayAdapter';
import { onlineBoardMetrics } from '../online/onlineBoardMetrics';
import {
  actionLabel,
  attackLabels,
  eventLabel,
  hiddenHandLabel,
  onlineBattleMessages,
  otherCardsLabel,
  phaseLabel,
  terminalMessage,
  unknownCardName,
} from '../online/onlineBattleMessages';
import type { OnlineLocale } from '../online/recoveryMessages';

export interface OnlineBattleProps {
  projection: MatchPlayerProjection;
  connectionLabel?: string;
  commandPending: boolean;
  commandError?: string | null;
  recentEvents?: readonly MatchViewerEvent[];
  locale?: OnlineLocale;
  /** OLG-114: このタブが操作権を持つか。falseなら観戦専用表示にし、操作ボタンを出さない。 */
  operator?: boolean;
  onAction: (action: MatchAction) => void;
  onExit: () => void;
}

function knownCard(printingId: string): Card | null {
  try {
    return cardByPrintingId(printingId);
  } catch {
    return null;
  }
}

function cardName(printingId: string, locale: OnlineLocale): string {
  return knownCard(printingId)?.name ?? unknownCardName(locale, printingId);
}

function CardVisual({
  card,
  locale,
  size = 'normal',
}: {
  card: MatchPublicCardProjection;
  locale: OnlineLocale;
  size?: 'small' | 'normal';
}) {
  const catalogCard = knownCard(card.printingId);
  const width = size === 'small' ? 46 : 72;

  return (
    <div className={`ob-card ob-card--${size}`} aria-label={cardName(card.printingId, locale)}>
      {catalogCard ? (
        <CardFrame card={catalogCard} width={width} upright />
      ) : (
        <div className="ob-card-unknown" title={card.printingId}>
          <span aria-hidden="true">?</span>
          <small>{onlineBattleMessages(locale).unknownCardShort}</small>
        </div>
      )}
    </div>
  );
}

function HiddenCard({ index, locale }: { index: number; locale: OnlineLocale }) {
  return (
    <div className="ob-card-back" aria-label={hiddenHandLabel(locale, index)}>
      <span aria-hidden="true">BD</span>
    </div>
  );
}

/**
 * 手札の帯。中身（cards）を渡すのは呼び出し側の責任 ─
 * ここでは「渡された物をそのまま出す」だけにして、秘匿判定はOnlineBoard側の
 * 位置的フラグ（viewer自身の板かどうか）に一本化する（visibleCardNamesと同じ考え方）。
 */
function HandRow({
  cards,
  hiddenCount,
  locale,
  label,
}: {
  cards: MatchPublicCardProjection[] | null;
  hiddenCount: number;
  locale: OnlineLocale;
  label: string;
}) {
  const m = onlineBattleMessages(locale);
  const count = cards ? cards.length : hiddenCount;
  return (
    <div className="ob-hand-row" aria-label={label}>
      <span className="ob-hand-row-label">{label}</span>
      <div className="ob-hand">
        {cards
          ? cards.map((card) => <CardVisual card={card} locale={locale} size="small" key={card.battleCardId} />)
          : Array.from({ length: Math.min(hiddenCount, 10) }, (_, index) => (
              <HiddenCard index={index} locale={locale} key={index} />
            ))}
        {!cards && hiddenCount > 10 && (
          <span className="ob-more-count">{otherCardsLabel(locale, hiddenCount - 10)}</span>
        )}
        {count === 0 && <span className="ob-empty-zone">{m.noCardsInHand}</span>}
      </div>
    </div>
  );
}

/**
 * 盤面本体。プロトタイプ（Battle.tsx）と同じ描画部品（Formation/ZoneCol/StatusBadges・
 * battle.css）で、サーバー権威projectionを表示専用の疑似BattleStateへ変換して描く
 * （battleDisplayAdapter.ts）。Battle.tsx/BoardParts.tsxの既存コードは無改修。
 */
function OnlineBoard({ projection, locale }: { projection: MatchPlayerProjection; locale: OnlineLocale }) {
  const m = onlineBattleMessages(locale);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return undefined;
    const measure = () => {
      setBox((prev) =>
        prev.w === el.clientWidth && prev.h === el.clientHeight
          ? prev
          : { w: el.clientWidth, h: el.clientHeight },
      );
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const { cardW, pileW, pileGap } = onlineBoardMetrics(box.h, box.w);
  const displayState = useMemo(() => projectionToDisplayState(projection), [projection]);
  const koShown = useMemo(() => computeKoShown(displayState), [displayState]);

  const deckRefMine = useRef<HTMLDivElement>(null);
  const apRefMine = useRef<HTMLDivElement>(null);
  const trashRefMine = useRef<HTMLDivElement>(null);
  const deckRefFoe = useRef<HTMLDivElement>(null);
  const apRefFoe = useRef<HTMLDivElement>(null);
  const trashRefFoe = useRef<HTMLDivElement>(null);

  const me = displayState.players[0];
  const foe = displayState.players[1];
  const isMyTurn = displayState.active === 0;

  const viewerBoard = projection.players[projection.viewerPlayer];
  const opponentBoard = projection.players[projection.viewerPlayer === 0 ? 1 : 0];
  // 相手の手札は常にnull固定（=中身へ触れない）。visibilityフィールドだけを信じない
  // （相手板が誤ってprivateで届いても漏らさない。OLG-133レビューfixと同じ位置的ガード）。
  const myHandCards = viewerBoard.hand.visibility === 'private' ? viewerBoard.hand.cards : null;
  const foeHiddenCount =
    opponentBoard.hand.visibility === 'hidden' ? opponentBoard.hand.count : opponentBoard.hand.cards.length;

  const fieldMaster = projection.field ? knownCard(projection.field.printingId) : null;

  return (
    <div
      ref={wrapRef}
      className="ob-board-inner"
      style={
        {
          '--card-w': `${cardW}px`,
          '--pile-w': `${pileW}px`,
          '--pile-gap': `${pileGap}px`,
        } as React.CSSProperties
      }
    >
      <div className="table-plane" aria-hidden="true" />
      <div className={`turn-badge ${isMyTurn ? 'mine' : 'theirs'}`}>
        {isMyTurn ? m.you : m.opponent} {m.acting}
      </div>

      <HandRow cards={null} hiddenCount={foeHiddenCount} locale={locale} label={m.opponentHand} />

      <div className="board-wrap">
        <div className="board">
          <div className="area enemy-area">
            <ZoneCol side={1} p={foe} deckRef={deckRefFoe} apRef={apRefFoe} trashRef={trashRefFoe} onOpenPile={() => {}} />
            {/* actorOrder等はキャラ1体もいない盤面を想定していない（実戦では常に1〜3体）。
             * 万一0体（版不一致・移行中データ等）でも画面が真っ白にならないよう、盤面ごと省く。 */}
            {foe.characters.length > 0 && (
              <Formation
                side={1}
                state={displayState}
                pops={[]}
                targeting={null}
                onTap={() => {}}
                koShown={koShown}
                cardW={cardW}
                vfxList={[]}
                plates={[]}
                motions={[]}
              />
            )}
          </div>

          <div className="field-strip">
            <div className={`strip-field ${fieldMaster ? 'has' : ''}`}>
              {fieldMaster ? (
                <>
                  <CardFrame card={fieldMaster} width={Math.round(70 * 0.58)} />
                  <span className="strip-field-name">{fieldMaster.name}</span>
                </>
              ) : (
                <span className="strip-field-none">FIELD</span>
              )}
            </div>
            <span className="strip-status">
              <StatusBadges p={foe} turn={displayState.turn} mine={false} />
              <StatusBadges p={me} turn={displayState.turn} mine />
            </span>
            <div className="phase-pill">
              <b className="turn-num">T{displayState.turn}</b>
              <em className="on">{phaseLabel(locale, projection.phase)}</em>
            </div>
          </div>

          <div className="area my-area">
            <ZoneCol side={0} p={me} deckRef={deckRefMine} apRef={apRefMine} trashRef={trashRefMine} onOpenPile={() => {}} />
            {me.characters.length > 0 && (
              <Formation
                side={0}
                state={displayState}
                pops={[]}
                targeting={null}
                onTap={() => {}}
                koShown={koShown}
                cardW={cardW}
                vfxList={[]}
                plates={[]}
                motions={[]}
              />
            )}
          </div>
        </div>
      </div>

      <HandRow cards={myHandCards} hiddenCount={0} locale={locale} label={m.yourHand} />
    </div>
  );
}

function visibleCardNames(projection: MatchPlayerProjection, locale: OnlineLocale): Map<string, string> {
  const names = new Map<string, string>();
  const add = (card: MatchPublicCardProjection | null | undefined) => {
    if (card) names.set(card.battleCardId, cardName(card.printingId, locale));
  };
  const viewer = projection.viewerPlayer;
  projection.players.forEach((board, index) => {
    board.characters.forEach((character) => {
      add(character.card);
      add(character.equipment);
    });
    board.trash.forEach(add);
    // PlayerLaneのisViewerと同じ位置的フラグでガードし、自分の手札以外はprivate配列が来ても参照しない。
    if (index === viewer && board.hand.visibility === 'private') {
      board.hand.cards.forEach(add);
    }
  });
  add(projection.field);
  return names;
}

/** フェーズを先へ進める操作は誤タップで取り消せないため、2回目の押下で確定する。 */
export function actionNeedsConfirmation(action: MatchAction): boolean {
  return action.type === 'endPlay' || action.type === 'pass' || action.type === 'endTurn';
}

export function OnlineBattle({
  projection,
  connectionLabel,
  commandPending,
  commandError,
  recentEvents = [],
  locale = 'ja-JP',
  operator = true,
  onAction,
  onExit,
}: OnlineBattleProps) {
  const m = onlineBattleMessages(locale);
  const resolvedConnectionLabel = connectionLabel ?? m.connectionOnline;
  const viewer = projection.viewerPlayer;
  const terminal = projection.terminal ? terminalMessage(locale, projection.terminal, viewer) : null;
  const actionCardNames = visibleCardNames(projection, locale);
  const resolveCardName = (printingId: string) => cardName(printingId, locale);
  const [confirmingAction, setConfirmingAction] = useState<string | null>(null);

  useEffect(() => {
    setConfirmingAction(null);
  }, [projection.revision, commandPending]);

  return (
    <main className="online-battle">
      <header className="ob-topbar">
        <button className="ob-exit" type="button" onClick={onExit} aria-label={m.backLabel}>
          {m.back}
        </button>
        <div className="ob-match-heading">
          <strong>ONLINE BATTLE</strong>
          <span>TURN {projection.turn} · {phaseLabel(locale, projection.phase)}</span>
        </div>
        <div className="ob-connection" role="status" aria-live="polite">
          {!operator && <span className="ob-spectator-badge">{m.spectatorBadge}</span>}
          <span className="ob-connection-dot" aria-hidden="true" />
          {resolvedConnectionLabel}
        </div>
      </header>

      <div className="ob-layout">
        <div className="ob-board">
          <OnlineBoard projection={projection} locale={locale} />

          {projection.pendingAttack && (
            <div className="ob-attack" role="status">
              <strong>{attackLabels(locale, {
                value: projection.pendingAttack.value,
                attackerSlot: projection.pendingAttack.attackerSlot,
                chosenSlot: projection.pendingAttack.chosenSlot,
                noGuard: projection.pendingAttack.noGuard,
                guardValue: projection.pendingAttack.guard?.value,
              }).title}</strong>
              <span>{resolveCardName(projection.pendingAttack.skillPrintingId)}</span>
              <small>
                {attackLabels(locale, {
                  value: projection.pendingAttack.value,
                  attackerSlot: projection.pendingAttack.attackerSlot,
                  chosenSlot: projection.pendingAttack.chosenSlot,
                  noGuard: projection.pendingAttack.noGuard,
                  guardValue: projection.pendingAttack.guard?.value,
                }).detail}
              </small>
            </div>
          )}

          {terminal && (
            <section className="ob-result" role="status" aria-live="polite">
              <span>RESULT</span>
              <strong>{terminal.title}</strong>
              <p>{terminal.detail}</p>
              <button type="button" onClick={onExit}>{m.backToDuelSpace}</button>
            </section>
          )}
        </div>

        <aside className="ob-rail" aria-label={m.battleInfoAndActions}>
          <section className="ob-rail-panel ob-status-panel">
            <h2>{m.matchStatus}</h2>
            <dl>
              <div><dt>{m.connection}</dt><dd>{resolvedConnectionLabel}</dd></div>
              <div><dt>{m.turn}</dt><dd>{projection.turn}</dd></div>
              <div><dt>{m.phase}</dt><dd>{phaseLabel(locale, projection.phase)}</dd></div>
              <div><dt>{m.activePlayer}</dt><dd>{projection.activePlayer === viewer ? m.you : m.opponent}</dd></div>
            </dl>
          </section>

          <section className="ob-rail-panel ob-action-panel" aria-labelledby="ob-action-title">
            <h2 id="ob-action-title">{m.actions}</h2>
            {!operator ? (
              <p className="ob-spectator-notice" role="status">{m.spectatorNotice}</p>
            ) : (
              <>
                {commandError && <p className="ob-command-error" role="alert">{commandError}</p>}
                {commandPending && <p className="ob-command-pending" role="status">{m.sendingAction}</p>}
                {!projection.terminal && projection.legalActions.length > 0 ? (
                  <div className="ob-actions">
                    {projection.legalActions.map((action, index) => {
                      const label = actionLabel(locale, action, actionCardNames);
                      const actionKey = JSON.stringify(action);
                      const needsConfirmation = actionNeedsConfirmation(action);
                      const confirming = needsConfirmation && confirmingAction === actionKey;
                      return (
                        <button
                          className={`ob-action${needsConfirmation ? ' is-phase' : ''}${confirming ? ' is-confirming' : ''}`}
                          type="button"
                          key={`${action.type}-${index}`}
                          disabled={commandPending}
                          aria-pressed={needsConfirmation ? confirming : undefined}
                          onClick={() => {
                            if (needsConfirmation && !confirming) {
                              setConfirmingAction(actionKey);
                              return;
                            }
                            setConfirmingAction(null);
                            onAction(action);
                          }}
                        >
                          <strong>{confirming ? m.confirmAgain : label.title}</strong>
                          <span>{confirming ? `${label.title}${m.cannotUndo}` : label.detail}</span>
                        </button>
                      );
                    })}
                  </div>
                ) : !projection.terminal ? (
                  <p className="ob-waiting" role="status">{m.waitingForOpponent}</p>
                ) : null}
              </>
            )}
          </section>

          <section className="ob-rail-panel ob-log-panel" aria-labelledby="ob-log-title">
            <h2 id="ob-log-title">{m.battleLog}</h2>
            {recentEvents.length > 0 ? (
              <>
                <p className="ob-sr-only" role="status" aria-live="polite" aria-atomic="true">
                  {eventLabel(locale, recentEvents.at(-1)!, viewer, resolveCardName)}
                </p>
                <ol className="ob-event-list">
                {recentEvents.map((event, index) => (
                  <li key={`${event.type}-${index}`}>{eventLabel(locale, event, viewer, resolveCardName)}</li>
                ))}
                </ol>
              </>
            ) : (
              <p className="ob-empty-log">{m.noLog}</p>
            )}
          </section>
        </aside>
      </div>
    </main>
  );
}
