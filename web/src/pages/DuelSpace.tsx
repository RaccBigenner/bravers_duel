import { cardByPrintingId } from '@bravers/engine';
import type { DuelSpaceActor } from '@bravers/protocol';
import { useEffect, useRef, useState } from 'react';
import { CardFrame } from '../CardFrame';
import { DuelSpaceTransportError, type DuelSpaceTransport } from '../online/duelSpaceTransport';

/**
 * OLG-400: デュエルスペース画面の土台。
 * 設計: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 3.3。NPCとプレイヤーを同じ
 * 「店内にいるデュエリスト」レイヤーへ、同じ大きさの名札として並べる。
 *
 * この増分でできること: NPCを選んで実際のサーバー権威NPC戦を開始できる。
 * PLAYER actorは在室が見えるだけで、直接対戦申請・観戦はまだ準備中（OLG-401/305待ち）。
 */

const HEARTBEAT_INTERVAL_MS = 8_000;

/** カタログに無いportraitKeyでも画面全体を巻き込んで壊さない（1体分の見た目が欠けるだけにする）。 */
function safeCard(printingId: string) {
  try {
    return cardByPrintingId(printingId);
  } catch {
    return null;
  }
}

function messageFor(error: unknown): string {
  if (error instanceof DuelSpaceTransportError) {
    switch (error.code) {
      case 'SESSION_REQUIRED':
        return 'セッションの期限が切れました。ホームに戻ってやり直してください。';
      case 'SESSION_INTEGRITY_FAILURE':
        return '通信の検証に失敗しました。もう一度お試しください。';
      case 'RATE_LIMITED':
        return '短時間に操作しすぎました。少し待ってからもう一度お試しください。';
      case 'NETWORK':
        return '通信エラーが発生しました。回線を確認してください。';
      default:
        return '通信エラーが発生しました。もう一度お試しください。';
    }
  }
  return '通信エラーが発生しました。もう一度お試しください。';
}

export function DuelSpace({
  transport,
  onStartNpcBattle,
  onExit,
}: {
  transport: DuelSpaceTransport;
  /** trueを返すと対戦画面へ遷移できたことを示す（呼び出し元がviewを切り替える）。 */
  onStartNpcBattle: () => Promise<boolean>;
  onExit: () => void;
}) {
  const [actors, setActors] = useState<readonly DuelSpaceActor[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [startingActorId, setStartingActorId] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    const refresh = () => {
      transport.enter().then(
        (response) => {
          if (cancelled) return;
          setActors(response.actors);
          setError(null);
        },
        (refreshError) => {
          if (cancelled) return;
          // 一覧が既にあるなら崩さず、初回失敗時だけエラーを出す（常に空白にしない）。
          setError(messageFor(refreshError));
        },
      );
    };
    refresh();
    const timer = setInterval(refresh, HEARTBEAT_INTERVAL_MS);
    return () => {
      cancelled = true;
      mountedRef.current = false;
      clearInterval(timer);
      void transport.leave().catch(() => {
        // 退室通知の失敗はTTL経過で自然に解消するため無視してよい。
      });
    };
  }, [transport]);

  const startBattle = (actor: DuelSpaceActor) => {
    setError(null);
    setStartingActorId(actor.actorId);
    onStartNpcBattle().then(
      (ready) => {
        if (!mountedRef.current) return;
        setStartingActorId(null);
        if (!ready) setError('対戦を開始できませんでした。もう一度お試しください。');
      },
      () => {
        if (!mountedRef.current) return;
        setStartingActorId(null);
        setError('対戦を開始できませんでした。もう一度お試しください。');
      },
    );
  };

  const npcActors = actors?.filter((actor) => actor.actorKind === 'npc') ?? [];
  const playerActors = actors?.filter((actor) => actor.actorKind === 'player') ?? [];

  return (
    <div className="duel-space">
      <div className="duel-space-inner">
        <header className="duel-space-header">
          <h1>デュエルスペース</h1>
          <button className="big-btn secondary slim" onClick={onExit}>ホームへ戻る</button>
        </header>
        <p className="duel-space-note">
          NPCとプレイヤーが同じ場所にいます。NPCを選ぶとすぐに対戦がはじまります。
        </p>
        {error && <p className="duel-space-error" role="alert">{error}</p>}
        {actors === null && !error && <p className="duel-space-loading">読み込み中…</p>}

        {actors !== null && (
          <ul className="duel-space-actor-list">
            {npcActors.map((actor) => {
              const card = safeCard(actor.portraitKey);
              const busy = startingActorId === actor.actorId;
              return (
                <li key={actor.actorId} className="duel-space-actor">
                  <div className="duel-space-portrait">
                    {card ? <CardFrame card={card} width={56} upright /> : null}
                  </div>
                  <div className="duel-space-actor-info">
                    <span className="duel-space-actor-name">
                      {actor.displayName}
                      <span className="duel-space-npc-badge">NPC</span>
                    </span>
                    <span className="duel-space-actor-status">対戦受付中</span>
                  </div>
                  <button
                    className="big-btn primary slim"
                    onClick={() => startBattle(actor)}
                    disabled={startingActorId !== null}
                  >
                    {busy ? '対戦を準備中…' : '対戦する'}
                  </button>
                </li>
              );
            })}
            {playerActors.map((actor) => (
              <li key={actor.actorId} className="duel-space-actor is-player">
                <div className="duel-space-portrait duel-space-portrait-player" aria-hidden="true">
                  <span>👤</span>
                </div>
                <div className="duel-space-actor-info">
                  <span className="duel-space-actor-name">{actor.displayName}</span>
                  <span className="duel-space-actor-status">対戦受付中</span>
                </div>
                <span className="duel-space-actor-soon">対戦申請は準備中</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
