import type { MatchId, QueueSeatId } from '@bravers/protocol';
import { useEffect, useRef, useState } from 'react';
import { QueueTransportError, type QueueTransport } from '../online/queueTransport';

/**
 * OLG-402: クイック対戦の待ち行列画面（G4）。
 * 設計: docs/ONLINE_IMPLEMENTATION_BACKLOG.md 8章（P4: OLG-402）。
 *
 * 画面を開くと自動的に待ち行列へ参加し、一定間隔で`join`（heartbeat兼マッチング試行）を
 * 呼び続ける。相手が見つかったら`onMatched`でmatchId/seatを呼び出し元へ渡すところまでを
 * 担う。OLG-300のRoomLobby同様、対戦本体（MatchDO.startPvpBattle）への実際の遷移は
 * 別増分の責務とする。「待機者なし/相手が待機中」の演出（OLG-403）はここでは持たず、
 * 待機中は常に同じ文言を出す。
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
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  onMatched,
  onExit,
}: {
  transport: QueueTransport;
  pollIntervalMs?: number;
  onMatched: (matchId: MatchId, seat: QueueSeatId) => void;
  onExit: () => void;
}) {
  const [waiting, setWaiting] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const matchedNotified = useRef(false);
  const leftRef = useRef(false);

  useEffect(() => {
    matchedNotified.current = false;
    leftRef.current = false;
    let cancelled = false;
    const attempt = () => {
      transport.join().then(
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
