import type { MatchId, QueueSeatId, QueueStatusPresence } from '@bravers/protocol';
import type { DeckList } from '@bravers/engine';
import { useEffect, useRef, useState } from 'react';
import { QueueTransportError, type QueueTransport } from '../online/queueTransport';

/**
 * OLG-402/OLG-403: クイック対戦の待ち行列画面（G4）。
 * 設計: docs/ONLINE_IMPLEMENTATION_BACKLOG.md 8章（P4: OLG-402/OLG-403）、
 * docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 375行「待機者なし/相手が待機中」。
 *
 * 画面を開くと自動的に待ち行列へ参加し、一定間隔で`join`（heartbeat兼マッチング試行）を
 * 呼び続ける。相手が見つかったら`onMatched`でmatchId/seatを呼び出し元へ渡すところまでを
 * 担う（呼び出し元がMatchDO.startPvpBattleへの実際の遷移を担う。`RoomLobby`の
 * `onRoomReady`と同じ役割分担）。あわせて`status`を一度読み、参加した瞬間に相手が
 * 見つかりそうか（「待機者なし/相手が待機中」の2段階）を表示する。取得に失敗しても
 * 待機自体は続けるためバッジを出さないだけに留め、画面を止めない。
 */

const DEFAULT_POLL_INTERVAL_MS = 2_000;

const ERROR_MESSAGES: Record<
  'SESSION_REQUIRED' | 'SESSION_INTEGRITY_FAILURE' | 'RATE_LIMITED' | 'QUEUE_ACCESS_UNAVAILABLE' | 'NETWORK',
  string
> = {
  SESSION_REQUIRED: 'セッションの期限が切れました。ホームに戻ってやり直してください。',
  SESSION_INTEGRITY_FAILURE: '通信の検証に失敗しました。もう一度お試しください。',
  RATE_LIMITED: '短時間に操作しすぎました。少し待ってからもう一度お試しください。',
  QUEUE_ACCESS_UNAVAILABLE: '通信エラーが発生しました。もう一度お試しください。',
  NETWORK: '通信エラーが発生しました。回線を確認してください。',
};

function messageFor(error: unknown): string {
  if (error instanceof QueueTransportError) return ERROR_MESSAGES[error.code];
  return ERROR_MESSAGES.QUEUE_ACCESS_UNAVAILABLE;
}

export function QuickMatch({
  transport,
  deck,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  onMatched,
  onExit,
}: {
  transport: QueueTransport;
  deck: DeckList;
  pollIntervalMs?: number;
  onMatched: (matchId: MatchId, seat: QueueSeatId) => void;
  onExit: () => void;
}) {
  const [waiting, setWaiting] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [presence, setPresence] = useState<QueueStatusPresence | null>(null);
  const matchedNotified = useRef(false);
  const leftRef = useRef(false);

  useEffect(() => {
    // OLG-403: 参加前の状況表示。取得できなければ黙って出さないだけにし、join自体は止めない。
    let cancelled = false;
    transport.status().then(
      (response) => {
        if (!cancelled) setPresence(response.presence);
      },
      () => {
        // 通信エラーはバッジを出さないだけに留める（待機の主フローとは独立させる）。
      },
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transport]);

  useEffect(() => {
    matchedNotified.current = false;
    leftRef.current = false;
    let cancelled = false;
    const attempt = () => {
      transport.join(deck).then(
        (response) => {
          if (cancelled) return;
          if (response.state === 'matched' && response.matchId && response.seat && !matchedNotified.current) {
            matchedNotified.current = true;
            setWaiting(false);
            setError(null);
            onMatched(response.matchId, response.seat);
            return;
          }
          setWaiting(true);
          setError(null);
        },
        (attemptError) => {
          if (cancelled) return;
          // 通信エラーは待機状態を崩さず、次のpollに任せる（画面を真っ白にしない）。
          setError(messageFor(attemptError));
        },
      );
    };
    attempt();
    const timer = setInterval(attempt, pollIntervalMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
      if (!matchedNotified.current && !leftRef.current) {
        void transport.cancel().catch(() => {
          // 退室通知の失敗はTTL経過で自然に解消するため無視してよい。
        });
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transport, pollIntervalMs]);

  const leave = () => {
    leftRef.current = true;
    setError(null);
    transport.cancel().then(
      () => onExit(),
      (cancelError) => {
        // キャンセルに失敗しても画面は閉じられるようにする（サーバー側はTTLで自然に解消する）。
        leftRef.current = true;
        setError(messageFor(cancelError));
        onExit();
      },
    );
  };

  return (
    <div className="quick-match">
      <div className="quick-match-card">
        <h1>クイック対戦</h1>
        {waiting && presence && (
          <p
            className={`quick-match-presence quick-match-presence-${presence}`}
            role="status"
          >
            {presence === 'available' ? '相手が待機中（すぐ始められそうです）' : '待機者なし（今参加すると待つ可能性があります）'}
            <span className="quick-match-presence-caveat">参加直前に別の対戦が成立する場合があります</span>
          </p>
        )}
        {waiting ? (
          <>
            <div className="quick-match-spinner" aria-hidden="true" />
            <p className="quick-match-note" role="status">対戦相手を探しています…</p>
          </>
        ) : (
          <p className="quick-match-note" role="status">対戦相手が見つかりました。対戦画面を準備しています…</p>
        )}
        {error && <p className="quick-match-error" role="alert">{error}</p>}
        <button className="big-btn secondary slim" onClick={leave} disabled={!waiting}>
          やめる
        </button>
      </div>
    </div>
  );
}
