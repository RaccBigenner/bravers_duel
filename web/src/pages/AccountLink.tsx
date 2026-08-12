/**
 * OLG-112 Web UI: LINE/Google linkingの連携ボタン（設計8.1: LINE主・Google副）。
 * 押すと`identityLinkTransport.ts`のstart()で`POST /auth/link/{provider}/start`を叩き、
 * 返ってきたauthorize URL（`redirectUrl`）へ`navigate`でtop-level遷移する。
 * `server/src/http/identityLinkController.ts`のcallbackがtoken等を含まない
 * `?identityLink=success|error&provider=...`のquery flagだけを付けてapp originへ302する設計のため、
 * mount時に`location.search`（`search`引数）をidentityLinkCallback.tsで読み、
 * 連携済み/失敗の表示をボタンの下へ出す。表示後はhistory.replaceState（`replaceSearch`引数）で
 * queryを消す（reloadや「戻る」で同じ結果表示が復活しないように）。
 */
import { useEffect, useState } from 'react';
import {
  IdentityLinkTransportError,
  type IdentityLinkProvider,
  type IdentityLinkTransport,
} from '../online/identityLinkTransport';
import {
  parseIdentityLinkCallbackStatus,
  stripIdentityLinkCallbackParams,
} from '../online/identityLinkCallback';
import { identityLinkStatusMessage } from '../online/identityLinkMessages';

const PROVIDER_LABELS: Record<IdentityLinkProvider, string> = {
  line: 'LINE',
  google: 'Google',
};

const ERROR_MESSAGES: Record<string, string> = {
  SESSION_REQUIRED: 'セッションの期限が切れました。ホームに戻ってやり直してください。',
  SESSION_INTEGRITY_FAILURE: '通信の検証に失敗しました。もう一度お試しください。',
  PROVIDER_ALREADY_LINKED: 'このアカウントはすでに連携済みです。',
  PROVIDER_LINK_UNAVAILABLE: '現在この連携は利用できません。しばらくしてからお試しください。',
  IDENTITY_LINK_UNAVAILABLE: '通信エラーが発生しました。もう一度お試しください。',
  RATE_LIMITED: '短時間に操作しすぎました。少し待ってからもう一度お試しください。',
  NETWORK: '通信エラーが発生しました。回線を確認してください。',
};

function messageFor(error: unknown): string {
  if (error instanceof IdentityLinkTransportError) {
    return ERROR_MESSAGES[error.code] ?? ERROR_MESSAGES.IDENTITY_LINK_UNAVAILABLE;
  }
  return ERROR_MESSAGES.IDENTITY_LINK_UNAVAILABLE;
}

function defaultNavigate(url: string): void {
  window.location.href = url;
}

// unit testはDOM無しのnode環境で走るため、`typeof window`で存在確認してから読む
// （defaultNavigateと違い、こちらはmount時に必ず呼ばれるため未定義だと即エラーになる）。
function defaultSearch(): string {
  return typeof window === 'undefined' ? '' : window.location.search;
}

function defaultReplaceSearch(search: string): void {
  if (typeof window === 'undefined') return;
  window.history.replaceState(null, '', window.location.pathname + search);
}

export function AccountLink({
  transport,
  onBack,
  navigate = defaultNavigate,
  search = defaultSearch,
  replaceSearch = defaultReplaceSearch,
}: {
  transport: IdentityLinkTransport;
  onBack: () => void;
  /** テスト用の差し替え。省略時は`window.location.href`へ実際に遷移する。 */
  navigate?: (url: string) => void;
  /** テスト用の差し替え。省略時は`location.search`を読む。 */
  search?: () => string;
  /** テスト用の差し替え。省略時は`history.replaceState`でURLからcallback queryを消す。 */
  replaceSearch?: (search: string) => void;
}) {
  const [linking, setLinking] = useState<IdentityLinkProvider | null>(null);
  const [error, setError] = useState<string | null>(null);
  // callbackのquery（identityLink=success|error&provider=...）はmount時に一度だけ読む
  // （lazy初期化はpureに保ち、URLを書き換える副作用は下のuseEffectへ分ける）。
  const [callbackStatus] = useState(() => identityLinkStatusMessage(parseIdentityLinkCallbackStatus(search())));

  useEffect(() => {
    // 読んだら即座にURLから消す（reloadや「戻る」で同じ結果表示が復活しないように）。
    if (callbackStatus === null) return;
    replaceSearch(stripIdentityLinkCallbackParams(search()));
    // mount時に一度だけ（callbackStatus/search/replaceSearchは初回描画時点のものを使う）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const startLink = (provider: IdentityLinkProvider) => {
    if (linking) return;
    setLinking(provider);
    setError(null);
    transport.start(provider).then(
      ({ redirectUrl }) => {
        // 遷移するのでlinkingは戻さない（戻すと遷移が終わる前にボタンが再度押せてしまう）。
        navigate(redirectUrl);
      },
      (startError) => {
        setLinking(null);
        setError(messageFor(startError));
      },
    );
  };

  return (
    <div className="page narrow">
      <header className="page-head">
        <button className="chip" onClick={onBack} disabled={linking !== null}>
          ← もどる
        </button>
        <h1 style={{ fontSize: 16, margin: 0 }}>アカウント連携</h1>
      </header>

      <p className="home-note">
        ゲスト状態のままだと機種変更やアプリ削除で進行が失われます。LINEまたはGoogleと連携すると復元できるようになります。
      </p>

      {error && <p className="support-form-error" role="alert">{error}</p>}

      <div className="home-menu">
        <button
          className="big-btn primary"
          onClick={() => startLink('line')}
          disabled={linking !== null}
        >
          {linking === 'line' ? '接続中…' : `${PROVIDER_LABELS.line}で連携する`}
        </button>
        <button
          className="big-btn secondary"
          onClick={() => startLink('google')}
          disabled={linking !== null}
        >
          {linking === 'google' ? '接続中…' : `${PROVIDER_LABELS.google}で連携する`}
        </button>
      </div>

      {callbackStatus && (
        <p
          className={callbackStatus.kind === 'success' ? 'identity-link-status-success' : 'support-form-error'}
          role={callbackStatus.kind === 'success' ? 'status' : 'alert'}
        >
          {callbackStatus.text}
        </p>
      )}
    </div>
  );
}
