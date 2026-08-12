import {
  SUPPORT_MESSAGE_BODY_MAX_LENGTH,
  SUPPORT_TICKET_BODY_MAX_LENGTH,
  SUPPORT_TICKET_CATEGORIES,
  buildSupportTicketDiagnosticSnapshot,
  validateSupportTicketSubmission,
  type SupportMessage,
  type SupportTicketCategory,
  type SupportTicketKind,
} from '@bravers/protocol';
import { useMemo, useState } from 'react';
import { SupportTicketTransportError, type SupportTicketTransport } from '../online/supportTicketTransport';

/**
 * OLG-406: 問い合わせ・意見フォーム（G4）。
 * 設計: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 249行 3.5「問い合わせ・意見」。
 *
 * 対戦中の自動添付（matchId/eventSequence）はこの画面が対戦中に開かれた時だけ
 * 呼び出し元から渡す。任意の診断情報（build/OS/ブラウザ/画面サイズ/locale/通信状態）は
 * この画面が自分のbrowser環境から作り、同意チェックの有無で`buildSupportTicketDiagnosticSnapshot`
 * (protocol、client/server共有)へ渡す前に採否が決まる。
 */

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

const ERROR_MESSAGES: Record<string, string> = {
  SESSION_REQUIRED: 'セッションの期限が切れました。ホームに戻ってやり直してください。',
  SESSION_INTEGRITY_FAILURE: '通信の検証に失敗しました。もう一度お試しください。',
  CATEGORY_INVALID: '種別を選び直してください。',
  KIND_INVALID: '返信要否を選び直してください。',
  BODY_EMPTY: '内容を入力してください。',
  BODY_TOO_LONG: `内容は${SUPPORT_TICKET_BODY_MAX_LENGTH}文字以内にしてください。`,
  DIAGNOSTICS_INVALID: '診断情報の形式が不正です。ページを再読み込みしてお試しください。',
  SUPPORT_TICKET_NOT_FOUND: '受付番号が見つかりませんでした。番号をご確認ください。',
  RATE_LIMITED: '短時間に操作しすぎました。少し待ってからもう一度お試しください。',
  SUPPORT_ACCESS_UNAVAILABLE: '通信エラーが発生しました。もう一度お試しください。',
  NETWORK: '通信エラーが発生しました。回線を確認してください。',
};

function messageFor(error: unknown): string {
  if (error instanceof SupportTicketTransportError) {
    return ERROR_MESSAGES[error.code] ?? ERROR_MESSAGES.SUPPORT_ACCESS_UNAVAILABLE;
  }
  return ERROR_MESSAGES.SUPPORT_ACCESS_UNAVAILABLE;
}

function detectOs(userAgent: string): string {
  if (/iphone|ipad|ipod/i.test(userAgent)) return 'iOS';
  if (/android/i.test(userAgent)) return 'Android';
  if (/mac os x/i.test(userAgent)) return 'macOS';
  if (/windows/i.test(userAgent)) return 'Windows';
  if (/linux/i.test(userAgent)) return 'Linux';
  return '不明';
}

function detectBrowser(userAgent: string): string {
  if (/edg\//i.test(userAgent)) return 'Edge';
  if (/chrome\//i.test(userAgent)) return 'Chrome';
  if (/crios\//i.test(userAgent)) return 'Chrome (iOS)';
  if (/fxios\//i.test(userAgent)) return 'Firefox (iOS)';
  if (/firefox\//i.test(userAgent)) return 'Firefox';
  if (/safari\//i.test(userAgent)) return 'Safari';
  return '不明';
}

/**
 * SSR/testのようにwindow/navigatorが無い（またはonLineのようなプロパティを欠く）実行環境でも
 * 例外にしない。取れなかった項目は`undefined`にし、`buildSupportTicketDiagnosticSnapshot`側の
 * 「値があれば含める」判定に委ねる。
 */
function browserDiagnosticContext(matchId: string | null, eventSequence: number | null) {
  const hasNavigator = typeof navigator !== 'undefined';
  const userAgent = hasNavigator ? navigator.userAgent : '';
  return {
    matchId,
    eventSequence,
    os: userAgent ? detectOs(userAgent) : undefined,
    browser: userAgent ? detectBrowser(userAgent) : undefined,
    screenSize: typeof window !== 'undefined' ? `${window.innerWidth}x${window.innerHeight}` : undefined,
    locale: hasNavigator && navigator.language ? navigator.language : undefined,
    networkStatus:
      hasNavigator && typeof navigator.onLine === 'boolean'
        ? (navigator.onLine ? 'online' : 'offline')
        : undefined,
  };
}

/**
 * OLG-406 残り: player側の返信スレッド閲覧・追記。受付番号表示画面から開く。
 * 開くまでは`getThread`を呼ばない(不要な通信を避ける、既存の受付番号表示画面の見た目を崩さない)。
 */
function SupportThread({
  transport,
  receiptId,
}: {
  transport: SupportTicketTransport;
  receiptId: string;
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [messages, setMessages] = useState<readonly SupportMessage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [replyBody, setReplyBody] = useState('');
  const [replySubmitting, setReplySubmitting] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);

  const load = () => {
    setLoading(true);
    setError(null);
    transport.getThread(receiptId).then(
      (result) => {
        setLoading(false);
        setMessages(result);
      },
      (loadError) => {
        setLoading(false);
        setError(messageFor(loadError));
      },
    );
  };

  const openThread = () => {
    setOpen(true);
    if (!messages) load();
  };

  const trimmedReply = replyBody.trim();
  const canReply =
    trimmedReply.length >= 1 && trimmedReply.length <= SUPPORT_MESSAGE_BODY_MAX_LENGTH && !replySubmitting;

  const sendReply = () => {
    if (!canReply) return;
    setReplySubmitting(true);
    setReplyError(null);
    transport.reply(receiptId, trimmedReply).then(
      (message) => {
        setReplySubmitting(false);
        setReplyBody('');
        setMessages((current) => [...(current ?? []), message]);
      },
      (submitError) => {
        setReplySubmitting(false);
        setReplyError(messageFor(submitError));
      },
    );
  };

  if (!open) {
    return (
      <button className="big-btn secondary slim" onClick={openThread}>
        やり取りを見る
      </button>
    );
  }

  return (
    <div className="support-form-thread">
      {loading && <p className="support-form-thread-loading">読み込み中…</p>}
      {error && <p className="support-form-error" role="alert">{error}</p>}
      {messages && (
        <ul className="support-form-thread-list">
          {messages.length === 0 && <li className="support-form-thread-empty">まだ返信はありません。</li>}
          {messages.map((message) => (
            <li
              key={message.messageId}
              className={`support-form-thread-message support-form-thread-message-${message.sender}`}
            >
              <span className="support-form-thread-sender">
                {message.sender === 'admin' ? '運営' : 'あなた'}
              </span>
              <p>{message.body}</p>
            </li>
          ))}
        </ul>
      )}
      {messages && (
        <label className="support-form-field">
          <span>追記する</span>
          <textarea
            value={replyBody}
            onChange={(event) => setReplyBody(event.target.value)}
            maxLength={SUPPORT_MESSAGE_BODY_MAX_LENGTH}
            rows={3}
            placeholder="続けて伝えたいことがあればご記入ください"
          />
        </label>
      )}
      {replyError && <p className="support-form-error" role="alert">{replyError}</p>}
      {messages && (
        <button className="big-btn primary slim" onClick={sendReply} disabled={!canReply}>
          {replySubmitting ? '送信中…' : '追記を送る'}
        </button>
      )}
    </div>
  );
}

export function SupportForm({
  transport,
  matchContext,
  onExit,
}: {
  transport: SupportTicketTransport;
  /** バトル中メニューから開かれた時だけ渡す。対戦中情報は同意に関わらず自動で添付される。 */
  matchContext?: { matchId: string; eventSequence: number } | null;
  onExit: () => void;
}) {
  const [category, setCategory] = useState<SupportTicketCategory | ''>('');
  const [kind, setKind] = useState<SupportTicketKind | ''>('');
  const [body, setBody] = useState('');
  const [diagnosticsConsent, setDiagnosticsConsent] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receiptId, setReceiptId] = useState<string | null>(null);

  const context = useMemo(
    () => browserDiagnosticContext(matchContext?.matchId ?? null, matchContext?.eventSequence ?? null),
    [matchContext],
  );
  const diagnosticsPreview = buildSupportTicketDiagnosticSnapshot(context, diagnosticsConsent);
  const hasDiagnosticsPreview = Object.keys(diagnosticsPreview).length > 0;

  const clientValidation = validateSupportTicketSubmission({ category, kind, body });
  const canSubmit = clientValidation.ok && !submitting;

  const submit = () => {
    if (!clientValidation.ok || submitting) return;
    setSubmitting(true);
    setError(null);
    transport
      .submit({
        category: category as SupportTicketCategory,
        kind: kind as SupportTicketKind,
        body: clientValidation.body,
        diagnostics: diagnosticsPreview,
      })
      .then(
        (response) => {
          setSubmitting(false);
          setReceiptId(response.receiptId);
        },
        (submitError) => {
          setSubmitting(false);
          setError(messageFor(submitError));
        },
      );
  };

  if (receiptId) {
    return (
      <div className="support-form">
        <div className="support-form-card">
          <h1>送信しました</h1>
          <p className="support-form-receipt-label">受付番号</p>
          <p className="support-form-receipt-id" role="status">{receiptId}</p>
          <p className="support-form-note">
            {kind === 'response_required'
              ? 'この番号を控えておくと、お問い合わせ内容の確認がスムーズです。'
              : 'ご意見ありがとうございました。'}
          </p>
          {kind === 'response_required' && <SupportThread transport={transport} receiptId={receiptId} />}
          <button className="big-btn primary" onClick={onExit}>閉じる</button>
        </div>
      </div>
    );
  }

  return (
    <div className="support-form">
      <div className="support-form-card">
        <h1>お問い合わせ・ご意見</h1>

        <label className="support-form-field">
          <span>種別</span>
          <select
            value={category}
            onChange={(event) => setCategory(event.target.value as SupportTicketCategory)}
          >
            <option value="" disabled>選んでください</option>
            {SUPPORT_TICKET_CATEGORIES.map((value) => (
              <option key={value} value={value}>{CATEGORY_LABELS[value]}</option>
            ))}
          </select>
        </label>

        <fieldset className="support-form-field support-form-kind">
          <legend>返信の要否</legend>
          <label>
            <input
              type="radio"
              name="support-kind"
              checked={kind === 'response_required'}
              onChange={() => setKind('response_required')}
            />
            返信がほしい（お問い合わせ）
          </label>
          <label>
            <input
              type="radio"
              name="support-kind"
              checked={kind === 'feedback_only'}
              onChange={() => setKind('feedback_only')}
            />
            返信は不要（ご意見）
          </label>
        </fieldset>

        <label className="support-form-field">
          <span>内容</span>
          <textarea
            value={body}
            onChange={(event) => setBody(event.target.value)}
            maxLength={SUPPORT_TICKET_BODY_MAX_LENGTH}
            rows={6}
            placeholder="不具合の状況や、ご意見をご記入ください"
          />
          <span className="support-form-counter">
            {body.trim().length}/{SUPPORT_TICKET_BODY_MAX_LENGTH}
          </span>
        </label>

        <label className="support-form-consent">
          <input
            type="checkbox"
            checked={diagnosticsConsent}
            onChange={(event) => setDiagnosticsConsent(event.target.checked)}
          />
          端末・ブラウザ等の診断情報を添付する（対応がスムーズになります）
        </label>
        {hasDiagnosticsPreview && (
          <div className="support-form-diagnostics-preview">
            <p>送信される診断情報</p>
            <ul>
              {Object.entries(diagnosticsPreview).map(([key, value]) => (
                <li key={key}>{key}: {value}</li>
              ))}
            </ul>
          </div>
        )}

        {error && <p className="support-form-error" role="alert">{error}</p>}

        <div className="support-form-actions">
          <button className="big-btn secondary slim" onClick={onExit} disabled={submitting}>やめる</button>
          <button className="big-btn primary slim" onClick={submit} disabled={!canSubmit}>
            {submitting ? '送信中…' : '送信する'}
          </button>
        </div>
      </div>
    </div>
  );
}
