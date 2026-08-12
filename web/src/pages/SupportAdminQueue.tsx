import {
  SUPPORT_TICKET_STATUSES,
  type SupportMessage,
  type SupportTicketAdminSummary,
  type SupportTicketCategory,
  type SupportTicketStatus,
} from '@bravers/protocol';
import { useEffect, useState } from 'react';
import { SupportAdminTransportError, type SupportAdminTransport } from '../online/supportAdminTransport';

/**
 * OLG-406 残り: 問い合わせ・意見の管理画面キュー(一覧・状態遷移)。
 * 設計: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 249行 3.5「プレイヤー通報とは別キューにし、
 * 管理画面で状態と対応履歴を管理する」。
 *
 * `server/src/http/supportAdminAccessController.ts`と同じく管理画面/管理者ロールを新たに作らない
 * 縮小範囲の判断。運用者が固定bearer token(`SUPPORT_TICKET_ADMIN_TOKEN`)を毎回この画面へ入力し、
 * sessionStorageにだけ残す(タブを閉じれば消える。長期保存はしない)。プレイヤー向け画面から辿れる
 * 導線は無く、`?admin=support-tickets`を直接開いた運用者だけが使う想定。
 */

const TOKEN_STORAGE_KEY = 'bd-support-admin-token';

const CATEGORY_LABELS: Record<SupportTicketCategory, string> = {
  bug: '不具合',
  rule: 'ルール',
  balance: 'バランス',
  ui: 'UI',
  account: 'アカウント',
  match_trade: '対戦/取引',
  request: '要望',
  other: 'その他',
};

const STATUS_LABELS: Record<SupportTicketStatus, string> = {
  open: '未対応',
  in_progress: '対応中',
  resolved: '解決済み',
  closed: 'クローズ',
};

const SENDER_LABELS: Record<SupportMessage['sender'], string> = {
  admin: '運営',
  player: 'プレイヤー',
};

const ERROR_MESSAGES: Record<string, string> = {
  SUPPORT_TICKET_ADMIN_TOKEN_INVALID: 'tokenが正しくありません。入力し直してください。',
  SUPPORT_TICKET_ADMIN_UNAVAILABLE: 'この機能はまだ運用開始されていません(token未設定)。',
  SUPPORT_TICKET_NOT_FOUND: 'このお問い合わせは見つかりませんでした(削除された可能性があります)。',
  AUTH_BODY_INVALID: '入力形式が不正でした。もう一度お試しください。',
  SUPPORT_ADMIN_UNAVAILABLE: '通信エラーが発生しました。もう一度お試しください。',
  NETWORK: '通信エラーが発生しました。回線を確認してください。',
};

function messageFor(error: unknown): string {
  if (error instanceof SupportAdminTransportError) {
    return ERROR_MESSAGES[error.code] ?? ERROR_MESSAGES.SUPPORT_ADMIN_UNAVAILABLE;
  }
  return ERROR_MESSAGES.SUPPORT_ADMIN_UNAVAILABLE;
}

function formatSubmittedAt(epochMs: number): string {
  try {
    return new Date(epochMs).toLocaleString('ja-JP');
  } catch {
    return String(epochMs);
  }
}

/** テスト/SSRのようにwindowが無い実行環境でも例外にしない(AccountLink.tsxのwindowSearch()と同じ形)。 */
function sessionStorageOrNull(): Storage | null {
  return typeof window === 'undefined' ? null : window.sessionStorage;
}

function readStoredToken(): string {
  try {
    return sessionStorageOrNull()?.getItem(TOKEN_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

function writeStoredToken(token: string): void {
  try {
    sessionStorageOrNull()?.setItem(TOKEN_STORAGE_KEY, token);
  } catch {
    // sessionStorageが使えない(private modeの容量制限等)場合も、この画面自体は動かし続ける
  }
}

function clearStoredToken(): void {
  try {
    sessionStorageOrNull()?.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // 上と同じ理由で無視する
  }
}

export function SupportAdminQueue({
  transport,
  onExit,
}: {
  transport: SupportAdminTransport;
  onExit: () => void;
}) {
  const [token, setToken] = useState(() => readStoredToken());
  const [tokenInput, setTokenInput] = useState('');
  const [statusFilter, setStatusFilter] = useState<SupportTicketStatus | null>(null);
  const [tickets, setTickets] = useState<readonly SupportTicketAdminSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [statusDraft, setStatusDraft] = useState<SupportTicketStatus>('open');
  const [saving, setSaving] = useState(false);
  const [messages, setMessages] = useState<readonly SupportMessage[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [replyDraft, setReplyDraft] = useState('');
  const [replying, setReplying] = useState(false);

  async function load(activeToken: string, status: SupportTicketStatus | null) {
    setLoading(true);
    setError('');
    try {
      const result = await transport.listTickets(activeToken, { status, before: null, limit: null });
      setTickets(result);
    } catch (e) {
      setError(messageFor(e));
      if (e instanceof SupportAdminTransportError && e.code === 'SUPPORT_TICKET_ADMIN_TOKEN_INVALID') {
        clearStoredToken();
        setToken('');
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (!token) return;
    void load(token, statusFilter);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, statusFilter]);

  function connect() {
    const trimmed = tokenInput.trim();
    if (!trimmed) return;
    writeStoredToken(trimmed);
    setToken(trimmed);
    setTokenInput('');
  }

  function openTicket(ticket: SupportTicketAdminSummary) {
    if (expandedId === ticket.ticketId) {
      setExpandedId(null);
      return;
    }
    setExpandedId(ticket.ticketId);
    setStatusDraft(ticket.status);
    setNoteDraft('');
    setReplyDraft('');
    setMessages([]);
    void loadMessages(ticket.ticketId);
  }

  async function loadMessages(ticketId: string) {
    setMessagesLoading(true);
    try {
      const result = await transport.listMessages(token, ticketId);
      setMessages(result);
    } catch (e) {
      setError(messageFor(e));
    } finally {
      setMessagesLoading(false);
    }
  }

  async function sendReply(ticketId: string) {
    const body = replyDraft.trim();
    if (!body) return;
    setReplying(true);
    setError('');
    try {
      const sent = await transport.reply(token, { ticketId, body });
      setMessages((prev) => [...prev, sent]);
      setReplyDraft('');
    } catch (e) {
      setError(messageFor(e));
    } finally {
      setReplying(false);
    }
  }

  async function saveStatus(ticketId: string) {
    setSaving(true);
    setError('');
    try {
      await transport.updateStatus(token, { ticketId, status: statusDraft, note: noteDraft.trim() || null });
      setTickets((prev) => prev.map((t) => (t.ticketId === ticketId ? { ...t, status: statusDraft } : t)));
      setExpandedId(null);
      setNoteDraft('');
    } catch (e) {
      setError(messageFor(e));
    } finally {
      setSaving(false);
    }
  }

  if (!token) {
    return (
      <div className="support-admin-queue">
        <div className="support-admin-card">
          <h1>問い合わせ管理</h1>
          <p className="support-admin-note">運用者用tokenを入力してください。</p>
          <label className="support-admin-field">
            <span>token</span>
            <input
              type="password"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') connect(); }}
              placeholder="SUPPORT_TICKET_ADMIN_TOKEN"
            />
          </label>
          {error && <p className="support-admin-error" role="alert">{error}</p>}
          <div className="support-admin-actions">
            <button className="big-btn secondary slim" onClick={onExit}>やめる</button>
            <button className="big-btn primary slim" onClick={connect} disabled={!tokenInput.trim()}>
              接続する
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="support-admin-queue">
      <div className="support-admin-card wide">
        <div className="support-admin-head">
          <h1>問い合わせ管理</h1>
          <button
            className="big-btn secondary slim"
            onClick={() => { clearStoredToken(); setToken(''); }}
          >
            切断
          </button>
        </div>

        <div className="support-admin-filters">
          <button
            className={`support-admin-chip ${statusFilter === null ? 'on' : ''}`}
            onClick={() => setStatusFilter(null)}
          >
            すべて
          </button>
          {SUPPORT_TICKET_STATUSES.map((status) => (
            <button
              key={status}
              className={`support-admin-chip ${statusFilter === status ? 'on' : ''}`}
              onClick={() => setStatusFilter(status)}
            >
              {STATUS_LABELS[status]}
            </button>
          ))}
        </div>

        {error && <p className="support-admin-error" role="alert">{error}</p>}
        {loading && <p className="support-admin-note">読み込み中…</p>}

        {!loading && tickets.length === 0 && !error && (
          <p className="support-admin-note">該当するお問い合わせはありません。</p>
        )}

        <ul className="support-admin-list">
          {tickets.map((ticket) => (
            <li key={ticket.ticketId} className="support-admin-item">
              <button className="support-admin-item-head" onClick={() => openTicket(ticket)}>
                <span className={`support-admin-status-badge status-${ticket.status}`}>
                  {STATUS_LABELS[ticket.status]}
                </span>
                <span className="support-admin-category">{CATEGORY_LABELS[ticket.category]}</span>
                <span className="support-admin-receipt">{ticket.receiptId}</span>
                <span className="support-admin-date">{formatSubmittedAt(ticket.submittedAtEpochMs)}</span>
              </button>
              <p className="support-admin-body">{ticket.body}</p>

              {expandedId === ticket.ticketId && (
                <div className="support-admin-detail">
                  <label className="support-admin-field">
                    <span>状態</span>
                    <select
                      value={statusDraft}
                      onChange={(e) => setStatusDraft(e.target.value as SupportTicketStatus)}
                    >
                      {SUPPORT_TICKET_STATUSES.map((status) => (
                        <option key={status} value={status}>{STATUS_LABELS[status]}</option>
                      ))}
                    </select>
                  </label>
                  <label className="support-admin-field">
                    <span>対応メモ(任意)</span>
                    <textarea
                      value={noteDraft}
                      onChange={(e) => setNoteDraft(e.target.value)}
                      rows={2}
                      placeholder="対応履歴として残ります"
                    />
                  </label>
                  <div className="support-admin-actions">
                    <button className="big-btn secondary slim" onClick={() => setExpandedId(null)}>閉じる</button>
                    <button
                      className="big-btn primary slim"
                      disabled={saving}
                      onClick={() => void saveStatus(ticket.ticketId)}
                    >
                      {saving ? '保存中…' : 'この状態で保存'}
                    </button>
                  </div>

                  <div className="support-admin-thread">
                    <h2>返信スレッド</h2>
                    {messagesLoading && <p className="support-admin-note">読み込み中…</p>}
                    {!messagesLoading && messages.length === 0 && (
                      <p className="support-admin-note">まだ返信はありません。</p>
                    )}
                    <ul className="support-admin-thread-list">
                      {messages.map((message) => (
                        <li key={message.messageId} className={`support-admin-thread-item sender-${message.sender}`}>
                          <span className="support-admin-thread-sender">{SENDER_LABELS[message.sender]}</span>
                          <p className="support-admin-thread-body">{message.body}</p>
                          <span className="support-admin-date">{formatSubmittedAt(message.createdAtEpochMs)}</span>
                        </li>
                      ))}
                    </ul>
                    <label className="support-admin-field">
                      <span>返信(プレイヤーへ送ります)</span>
                      <textarea
                        value={replyDraft}
                        onChange={(e) => setReplyDraft(e.target.value)}
                        rows={3}
                        maxLength={2_000}
                        placeholder="返信内容を入力してください"
                      />
                    </label>
                    <div className="support-admin-actions">
                      <button
                        className="big-btn primary slim"
                        disabled={replying || !replyDraft.trim()}
                        onClick={() => void sendReply(ticket.ticketId)}
                      >
                        {replying ? '送信中…' : '返信する'}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>

        <div className="support-admin-actions">
          <button className="big-btn secondary slim" onClick={onExit}>やめる</button>
        </div>
      </div>
    </div>
  );
}
