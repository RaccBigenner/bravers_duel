import type {
  MatchSpectatorCardProjection,
  MatchSpectatorPlayerBoardProjection,
  MatchSpectatorProjection,
  MatchTerminalProjection,
  RoomSpectateResponse,
  RoomSpectatorProjectionResponse,
} from '@bravers/protocol';
import { cardByPrintingId, type Card } from '@bravers/engine';
import { useEffect, useRef, useState } from 'react';
import { CardFrame } from '../CardFrame';
import { RoomTransportError, type RoomErrorCode } from '../online/roomTransport';
import { joinAttributeLabels, onlineBattleMessages, phaseLabel } from '../online/onlineBattleMessages';
import { spectatorMessages } from '../online/spectatorMessages';
import type { OnlineLocale } from '../online/recoveryMessages';

/**
 * OLG-305 残り: Web UI（観戦者用画面、操作UIなし）。招待URL(#spectate=CODE&token=...)で
 * 開かれる想定。既存のOnlineBattle.tsxはMatchPlayerProjection（自分の手札・legalActions等）
 * を前提にしたコンポーネント構成のため、そのまま流用せずMatchSpectatorProjection専用に
 * 作り直す（battleCardIdを持たないため、CardVisualのkey生成含め別実装が必要）。
 * CSSクラス(`ob-*`)は視認性・タップ領域が確認済みのOnlineBattle.tsxと共通のものを再利用する。
 */

const DEFAULT_POLL_INTERVAL_MS = 1_500;

/** OLG-300のroom API（`/rooms/:code/spectate*`）のうち観戦画面が使う最小面。 */
export interface SpectateTransport {
  spectate(code: string, spectatorToken: string): Promise<RoomSpectateResponse>;
  spectateProjection(code: string, spectatorToken: string): Promise<RoomSpectatorProjectionResponse>;
}

function knownCard(printingId: string): Card | null {
  try {
    return cardByPrintingId(printingId);
  } catch {
    return null;
  }
}

function cardName(printingId: string, locale: OnlineLocale): string {
  const catalogCard = knownCard(printingId);
  if (catalogCard) return catalogCard.name;
  return locale === 'ja-JP' ? `未登録カード（${printingId}）` : `Unknown card (${printingId})`;
}

function seatLabel(locale: OnlineLocale, index: 0 | 1): string {
  const m = spectatorMessages(locale);
  return index === 0 ? m.host : m.guest;
}

function CardVisual({
  card,
  locale,
  size = 'normal',
}: {
  card: MatchSpectatorCardProjection;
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
        </div>
      )}
    </div>
  );
}

function SpectatorPlayerLane({
  board,
  seatIndex,
  isActive,
  locale,
}: {
  board: MatchSpectatorPlayerBoardProjection;
  seatIndex: 0 | 1;
  isActive: boolean;
  locale: OnlineLocale;
}) {
  const m = spectatorMessages(locale);
  const latestTrash = board.trash.at(-1);
  const hiddenCount = board.hand.count;

  return (
    <section
      className={`ob-player${isActive ? ' is-active' : ''}`}
      aria-label={seatLabel(locale, seatIndex)}
    >
      <header className="ob-player-summary">
        <div>
          <span className="ob-player-name">{seatLabel(locale, seatIndex)}</span>
          {isActive && <span className="ob-turn-badge">{m.activePlayer}</span>}
        </div>
        <dl className="ob-resource-list">
          <div><dt>{m.ap}</dt><dd>{board.apCount}</dd></div>
          <div><dt>{m.deck}</dt><dd>{board.deckCount}</dd></div>
          <div><dt>{m.hand}</dt><dd>{hiddenCount}</dd></div>
          <div><dt>{m.trash}</dt><dd>{board.trash.length}</dd></div>
        </dl>
      </header>

      <div className="ob-character-row" aria-label={m.characters}>
        {board.characters.map((character, slot) => (
          <article
            className={`ob-character${slot === board.actorSlot ? ' is-actor' : ''}`}
            key={`${seatIndex}-${slot}`}
          >
            <span className="ob-slot-label">
              {slot === board.actorSlot ? 'ACTOR' : `SLOT ${slot + 1}`}
            </span>
            <CardVisual card={character.card} locale={locale} />
            <div className="ob-character-stats">
              <span>{m.damage} {character.damage}</span>
              {character.addedAttributes.length > 0 && (
                <span title={joinAttributeLabels(locale, character.addedAttributes)}>
                  {joinAttributeLabels(locale, character.addedAttributes)}
                </span>
              )}
            </div>
            {character.equipment && (
              <div className="ob-equipment">
                <span>{m.equipment}</span>
                <CardVisual card={character.equipment} locale={locale} size="small" />
              </div>
            )}
          </article>
        ))}
      </div>

      <div className="ob-zone-row">
        <div className="ob-hand" aria-label={m.hiddenHand}>
          {Array.from({ length: Math.min(hiddenCount, 8) }, (_, index) => (
            <div className="ob-card-back" key={index} aria-label={m.hiddenHand}>
              <span aria-hidden="true">BD</span>
            </div>
          ))}
          {hiddenCount > 8 && <span className="ob-more-count">+{hiddenCount - 8}</span>}
          {hiddenCount === 0 && <span className="ob-empty-zone">-</span>}
        </div>
        <div className="ob-trash-top" aria-label={m.trash}>
          <span>TRASH</span>
          {latestTrash ? <CardVisual card={latestTrash} locale={locale} size="small" /> : <span className="ob-empty-zone">-</span>}
        </div>
      </div>
    </section>
  );
}

function spectatorTerminalMessage(
  locale: OnlineLocale,
  terminal: MatchTerminalProjection,
): { title: string; detail: string } {
  const om = onlineBattleMessages(locale);
  if (terminal.state === 'cancelled') {
    return {
      title: om.matchCancelled,
      detail: terminal.reason === 'start_failed' ? om.matchStartFailed : om.matchCancelledByServer,
    };
  }
  const title = terminal.winner === null
    ? om.draw
    : locale === 'ja-JP'
      ? `${seatLabel(locale, terminal.winner)}の勝利`
      : `${seatLabel(locale, terminal.winner)} wins`;
  const detail = terminal.state === 'abandoned'
    ? om.abandoned
    : terminal.reason === 'wipeout'
      ? om.wipeout
      : terminal.reason === 'deckout'
        ? om.deckout
        : om.turnLimit;
  return { title, detail };
}

const JOIN_ERROR_MESSAGES: Record<RoomErrorCode, keyof ReturnType<typeof spectatorMessages> | null> = {
  ROOM_NOT_FOUND: 'roomGone',
  ROOM_SPECTATE_TOKEN_INVALID: 'tokenInvalid',
  ROOM_SPECTATE_IS_PARTICIPANT: 'isParticipant',
  ROOM_SPECTATE_FULL: 'full',
  ROOM_SPECTATE_NOT_MEMBER: 'tokenInvalid',
  ROOM_FULL: null,
  ROOM_SELF_JOIN: null,
  ROOM_NOT_MEMBER: null,
  ROOM_NOT_HOST: null,
  ROOM_CODE_EXHAUSTED: null,
  SESSION_REQUIRED: null,
  SESSION_INTEGRITY_FAILURE: null,
  RATE_LIMITED: null,
  ROOM_ACCESS_UNAVAILABLE: null,
  ROOM_MATCH_START_UNAVAILABLE: null,
  NETWORK: null,
};

function messageFor(error: unknown, locale: OnlineLocale): string {
  const m = spectatorMessages(locale);
  if (error instanceof RoomTransportError) {
    const key = JOIN_ERROR_MESSAGES[error.code];
    if (key) return m[key] as string;
  }
  return m.unavailable;
}

export function Spectate({
  transport,
  code,
  spectatorToken,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  locale = 'ja-JP',
  onExit,
}: {
  transport: SpectateTransport;
  code: string;
  spectatorToken: string;
  pollIntervalMs?: number;
  locale?: OnlineLocale;
  onExit: () => void;
}) {
  const m = spectatorMessages(locale);
  const [phase, setPhase] = useState<'connecting' | 'watching' | 'error'>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [spectatorCount, setSpectatorCount] = useState(0);
  const [projection, setProjection] = useState<MatchSpectatorProjection | null>(null);
  const joinedRef = useRef(false);

  // 参加登録(在籍を1件増やす)は一度だけ。code/tokenが変わったら別画面として再マウントされる想定。
  useEffect(() => {
    if (joinedRef.current) return;
    joinedRef.current = true;
    transport.spectate(code, spectatorToken).then(
      (response) => {
        setSpectatorCount(response.spectatorCount);
        setPhase('watching');
      },
      (joinError) => {
        setError(messageFor(joinError, locale));
        setPhase('error');
      },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (phase !== 'watching') return;
    let cancelled = false;
    const poll = () => {
      transport.spectateProjection(code, spectatorToken).then(
        (response) => {
          if (cancelled) return;
          setProjection(response.projection);
        },
        (pollError) => {
          if (cancelled) return;
          if (
            pollError instanceof RoomTransportError &&
            (pollError.code === 'ROOM_NOT_FOUND' ||
              pollError.code === 'ROOM_SPECTATE_TOKEN_INVALID' ||
              pollError.code === 'ROOM_SPECTATE_NOT_MEMBER')
          ) {
            setError(messageFor(pollError, locale));
            setPhase('error');
          }
          // それ以外(一時的な通信エラー等)は次のpollに任せ、盤面をここでは崩さない。
        },
      );
    };
    poll();
    const timer = setInterval(poll, pollIntervalMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, pollIntervalMs]);

  // 接続中/エラー/対戦開始待ちの3状態は、既に視認性・タップ領域を確認済みのroom-lobby-*を再利用する
  // （新規パレット導入を避ける。掟「配色の統一(UI要素): 既存パレットを再利用する」）。
  if (phase === 'connecting') {
    return (
      <div className="room-lobby">
        <div className="room-lobby-card">
          <p role="status">{m.connecting}</p>
        </div>
      </div>
    );
  }

  if (phase === 'error') {
    return (
      <div className="room-lobby">
        <div className="room-lobby-card">
          <p className="room-lobby-error" role="alert">{error}</p>
          <button className="big-btn secondary slim" type="button" onClick={onExit}>{m.back}</button>
        </div>
      </div>
    );
  }

  if (!projection) {
    return (
      <div className="room-lobby">
        <div className="room-lobby-card">
          <p role="status">{m.waitingForMatch}</p>
          <p className="room-lobby-note">{m.spectatorCount(spectatorCount)}</p>
          <button className="big-btn secondary slim" type="button" onClick={onExit}>{m.back}</button>
        </div>
      </div>
    );
  }

  const terminal = projection.terminal ? spectatorTerminalMessage(locale, projection.terminal) : null;

  return (
    <main className="online-battle spectate-view">
      <header className="ob-topbar">
        <button className="ob-exit" type="button" onClick={onExit} aria-label={m.back}>{m.back}</button>
        <div className="ob-match-heading">
          <strong>{m.title.toUpperCase()}</strong>
          <span>{m.turn} {projection.turn} · {phaseLabel(locale, projection.phase)}</span>
        </div>
        <div className="ob-connection" role="status" aria-live="polite">
          <span className="ob-connection-dot" aria-hidden="true" />
          {m.spectatorCount(spectatorCount)}
        </div>
      </header>

      <div className="ob-layout">
        <div className="ob-board">
          <SpectatorPlayerLane
            board={projection.players[1]}
            seatIndex={1}
            isActive={projection.activePlayer === 1}
            locale={locale}
          />

          <section className="ob-center" aria-label={m.field}>
            <div className="ob-field-zone">
              <span className="ob-zone-title">{m.field.toUpperCase()}</span>
              {projection.field ? (
                <div className="ob-field-card">
                  <CardVisual card={projection.field} locale={locale} size="small" />
                  <span>
                    {cardName(projection.field.printingId, locale)}
                    <small>{seatLabel(locale, projection.field.owner)}</small>
                  </span>
                </div>
              ) : (
                <span className="ob-empty-zone">{m.noField}</span>
              )}
            </div>
            {projection.pendingAttack && (
              <div className="ob-attack" role="status">
                <strong>{cardName(projection.pendingAttack.skillPrintingId, locale)}</strong>
                <span>{projection.pendingAttack.value}</span>
              </div>
            )}
          </section>

          <SpectatorPlayerLane
            board={projection.players[0]}
            seatIndex={0}
            isActive={projection.activePlayer === 0}
            locale={locale}
          />

          {terminal && (
            <section className="ob-result" role="status" aria-live="polite">
              <span>{m.result}</span>
              <strong>{terminal.title}</strong>
              <p>{terminal.detail}</p>
              <button type="button" onClick={onExit}>{m.back}</button>
            </section>
          )}
        </div>
      </div>
    </main>
  );
}
