import type { MatchId, RoomDescriptor, RoomSeatId } from '@bravers/protocol';
import type { DeckList } from '@bravers/engine';
import { useEffect, useRef, useState } from 'react';
import { RoomTransportError, type RoomErrorCode, type RoomTransport } from '../online/roomTransport';

/**
 * OLG-300のroom API上に載る招待ルームUI（Step G）。作成/参加/Ready/待機だけを扱う。
 *
 * OLG-301: Readyは呼び出し元(App.tsx)から渡された自分のdeckを一緒に送る。room.state===
 * 'starting'になった後の実際の対戦開始（seat token発行〜WS接続）はこのコンポーネントの
 * 責務ではなく、`onRoomReady`でmatchIdとviewerSeatを呼び出し元へ渡すところまでを担う。
 */

const DEFAULT_POLL_INTERVAL_MS = 2_000;

const ERROR_MESSAGES: Record<RoomErrorCode, string> = {
  ROOM_NOT_FOUND: 'このコードのルームが見つかりません。期限切れか、入力ミスの可能性があります。',
  ROOM_FULL: 'このルームはすでに2人揃っています。',
  ROOM_SELF_JOIN: '自分が作ったルームには参加できません。相手にコードを伝えてください。',
  ROOM_NOT_MEMBER: 'このルームのメンバーではありません。',
  ROOM_NOT_HOST: 'ホストだけが観戦者を招待できます。',
  ROOM_CODE_EXHAUSTED: '混雑しています。少し待ってからもう一度お試しください。',
  ROOM_SPECTATE_TOKEN_INVALID: '観戦用の招待URLが無効です。',
  ROOM_SPECTATE_IS_PARTICIPANT: '対戦者本人はこの試合を観戦できません。',
  ROOM_SPECTATE_FULL: 'この試合の観戦者はすでに定員（20人）に達しています。',
  ROOM_SPECTATE_NOT_MEMBER: '観戦の参加登録が必要です。',
  SESSION_REQUIRED: 'セッションの期限が切れました。ホームに戻ってやり直してください。',
  SESSION_INTEGRITY_FAILURE: '通信の検証に失敗しました。もう一度お試しください。',
  RATE_LIMITED: '短時間に操作しすぎました。少し待ってからもう一度お試しください。',
  ROOM_ACCESS_UNAVAILABLE: '通信エラーが発生しました。もう一度お試しください。',
  ROOM_MATCH_START_UNAVAILABLE: '対戦の準備に失敗しました。もう一度「準備完了」を押してください。',
  NETWORK: '通信エラーが発生しました。回線を確認してください。',
};

function messageFor(error: unknown): string {
  if (error instanceof RoomTransportError) return ERROR_MESSAGES[error.code];
  return ERROR_MESSAGES.ROOM_ACCESS_UNAVAILABLE;
}

function inviteUrl(code: string): string {
  const url = new URL(location.href);
  url.hash = `room=${code}`;
  return url.toString();
}

/** OLG-305: 招待URLとは別に、観戦用token付きのURL(#spectate=CODE&token=...)を組む。 */
function spectateInviteUrl(code: string, spectatorToken: string): string {
  const url = new URL(location.href);
  url.hash = `spectate=${code}&token=${spectatorToken}`;
  return url.toString();
}

interface RoomState {
  code: string;
  viewerSeat: RoomSeatId;
  room: RoomDescriptor;
}

export function RoomLobby({
  transport,
  deck,
  initialCode = null,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  onRoomReady,
  onExit,
}: {
  transport: RoomTransport;
  /** OLG-301: Ready時に自分の座席用として送るdeck。呼び出し元(App.tsx)が用意する。 */
  deck: DeckList;
  initialCode?: string | null;
  pollIntervalMs?: number;
  onRoomReady: (matchId: MatchId, viewerSeat: RoomSeatId) => void;
  onExit: () => void;
}) {
  const [joinCode, setJoinCode] = useState(initialCode ?? '');
  const [state, setState] = useState<RoomState | null>(null);
  const [busy, setBusy] = useState<'create' | 'join' | 'ready' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  const readyNotified = useRef(false);
  // OLG-305: hostだけが押せる「観戦者を招待」ボタンの状態。roomのstate(create/join/ready)とは独立。
  const [spectatorInviteBusy, setSpectatorInviteBusy] = useState(false);
  const [spectatorInviteError, setSpectatorInviteError] = useState<string | null>(null);
  const [spectatorInviteCopied, setSpectatorInviteCopied] = useState(false);

  useEffect(() => {
    if (!state || state.room.state === 'starting') return;
    const timer = setInterval(() => {
      transport.roomState(state.code).then(
        (response) => {
          setState({ code: state.code, viewerSeat: response.viewerSeat, room: response.room });
        },
        (pollError) => {
          if (pollError instanceof RoomTransportError && pollError.code === 'ROOM_NOT_FOUND') {
            setGone(true);
            setState(null);
          }
          // それ以外（一時的な通信エラー等）は次のpollに任せ、盤面をここでは崩さない。
        },
      );
    }, pollIntervalMs);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.code, state?.room.state, pollIntervalMs]);

  useEffect(() => {
    if (state?.room.state === 'starting' && state.room.matchId && !readyNotified.current) {
      readyNotified.current = true;
      onRoomReady(state.room.matchId, state.viewerSeat);
    }
  }, [state, onRoomReady]);

  const create = () => {
    setError(null);
    setBusy('create');
    transport.createRoom().then(
      (response) => {
        setBusy(null);
        setState({ code: response.room.code, viewerSeat: response.viewerSeat, room: response.room });
      },
      (createError) => {
        setBusy(null);
        setError(messageFor(createError));
      },
    );
  };

  const join = (code: string) => {
    const normalized = code.trim().toUpperCase();
    if (normalized.length === 0) return;
    setError(null);
    setBusy('join');
    transport.joinRoom(normalized).then(
      (response) => {
        setBusy(null);
        setState({ code: response.room.code, viewerSeat: response.viewerSeat, room: response.room });
      },
      (joinError) => {
        setBusy(null);
        setError(messageFor(joinError));
      },
    );
  };

  const markReady = () => {
    if (!state) return;
    setError(null);
    setBusy('ready');
    transport.markReady(state.code, deck).then(
      (response) => {
        setBusy(null);
        setState({ code: state.code, viewerSeat: response.viewerSeat, room: response.room });
      },
      (readyError) => {
        setBusy(null);
        setError(messageFor(readyError));
      },
    );
  };

  /** OLG-305: 観戦用招待token(room codeとは別値)を発行し、その招待URLをクリップボードへコピーする。 */
  const inviteSpectator = () => {
    if (!state) return;
    setSpectatorInviteError(null);
    setSpectatorInviteCopied(false);
    setSpectatorInviteBusy(true);
    transport.issueSpectatorInvite(state.code).then(
      (response) => {
        setSpectatorInviteBusy(false);
        void navigator.clipboard
          ?.writeText(spectateInviteUrl(response.code, response.spectatorToken))
          .then(() => setSpectatorInviteCopied(true));
      },
      (inviteError) => {
        setSpectatorInviteBusy(false);
        setSpectatorInviteError(messageFor(inviteError));
      },
    );
  };

  const backToChoice = () => {
    setState(null);
    setGone(false);
    setError(null);
    setJoinCode('');
    readyNotified.current = false;
    setSpectatorInviteBusy(false);
    setSpectatorInviteError(null);
    setSpectatorInviteCopied(false);
  };

  if (gone) {
    return (
      <div className="room-lobby">
        <div className="room-lobby-card">
          <p role="alert">{ERROR_MESSAGES.ROOM_NOT_FOUND}</p>
          <button className="big-btn primary" onClick={backToChoice}>ルーム選択に戻る</button>
          <button className="big-btn secondary" onClick={onExit}>ホームへ戻る</button>
        </div>
      </div>
    );
  }

  if (!state) {
    return (
      <div className="room-lobby">
        <div className="room-lobby-card">
          <h1>招待対戦</h1>
          <p className="room-lobby-note">
            友達を招待して2人で対戦します。ルームを作るか、もらったコードで参加してください。
          </p>
          {error && <p className="room-lobby-error" role="alert">{error}</p>}
          <button className="big-btn primary" onClick={create} disabled={busy !== null}>
            {busy === 'create' ? 'ルームを作成中…' : 'ルームを作る'}
          </button>
          <div className="room-lobby-join">
            <label htmlFor="room-join-code">招待コード</label>
            <input
              id="room-join-code"
              value={joinCode}
              onChange={(event) => setJoinCode(event.target.value.toUpperCase())}
              placeholder="ABCDEF"
              maxLength={6}
              autoComplete="off"
              autoCapitalize="characters"
              inputMode="text"
            />
            <button
              className="big-btn secondary"
              onClick={() => join(joinCode)}
              disabled={busy !== null || joinCode.trim().length === 0}
            >
              {busy === 'join' ? '参加中…' : 'コードで参加する'}
            </button>
          </div>
          <button className="big-btn secondary slim" onClick={onExit}>ホームへ戻る</button>
        </div>
      </div>
    );
  }

  const { room, viewerSeat, code } = state;
  const selfReady = viewerSeat === 'host' ? room.hostReady : room.guestReady;
  const otherReady = viewerSeat === 'host' ? room.guestReady : room.hostReady;
  const otherJoined = room.state !== 'waiting_for_guest';
  const otherLabel = viewerSeat === 'host' ? '相手（招待した人）' : 'ホスト';

  return (
    <div className="room-lobby">
      <div className="room-lobby-card">
        {room.state === 'starting' ? (
          <>
            <h1>まもなく対戦がはじまります</h1>
            <p className="room-lobby-note">両者の準備が整いました。対戦画面を準備しています…</p>
          </>
        ) : (
          <>
            <h1>ルームコード</h1>
            <p className="room-lobby-code" aria-label="招待コード">{code}</p>
            <button
              className="big-btn secondary slim"
              onClick={() => { void navigator.clipboard?.writeText(inviteUrl(code)); }}
            >
              招待URLをコピー
            </button>
            {viewerSeat === 'host' && (
              <button
                className="big-btn secondary slim"
                onClick={inviteSpectator}
                disabled={spectatorInviteBusy}
              >
                {spectatorInviteBusy
                  ? '発行中…'
                  : spectatorInviteCopied
                    ? '観戦URLをコピーしました'
                    : '観戦者を招待（URLをコピー）'}
              </button>
            )}
            {spectatorInviteError && <p className="room-lobby-error" role="alert">{spectatorInviteError}</p>}
            {error && <p className="room-lobby-error" role="alert">{error}</p>}
            <dl className="room-lobby-status">
              <div className={selfReady ? 'is-ready' : undefined}>
                <dt>あなた</dt>
                <dd>{selfReady ? '準備完了' : '未準備'}</dd>
              </div>
              <div className={otherReady ? 'is-ready' : undefined}>
                <dt>{otherLabel}</dt>
                <dd>{!otherJoined ? '未参加' : otherReady ? '準備完了' : '未準備'}</dd>
              </div>
            </dl>
            <button
              className="big-btn primary"
              onClick={markReady}
              disabled={busy !== null || selfReady}
            >
              {selfReady ? '準備完了しました' : busy === 'ready' ? '送信中…' : '準備完了にする'}
            </button>
            <button className="big-btn secondary slim" onClick={backToChoice} disabled={busy !== null}>
              ルームを出る
            </button>
          </>
        )}
      </div>
    </div>
  );
}
