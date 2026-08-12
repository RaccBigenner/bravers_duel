import { useState } from 'react';
import type { OnlineLocale } from './recoveryMessages';
import type { IdentityLinkCallbackStatus } from './identityLinkCallback';
import {
  IdentityLinkTransportError,
  type ExternalIdentityLinkProvider,
  type IdentityLinkTransport,
} from './identityLinkTransport';
import { identityLinkButtonLabel, identityLinkErrorMessage, identityLinkMessage } from './identityLinkMessages';

/**
 * OLG-112: Home画面に置くLINE主/Google副の連携ボタンと、連携結果（成功/失敗）表示。
 * ボタン押下時の開始エラーは自分のstateで持ち、リダイレクト後に戻ってきたcallback結果は
 * `status`（App.tsxがURL queryから読んで渡す）で受け取る。両方とも同じ文言関数を使う。
 */
export interface IdentityLinkPanelProps {
  locale: OnlineLocale;
  status: IdentityLinkCallbackStatus;
  transport: IdentityLinkTransport;
  /** test用フック。既定はtop-level navigation（実際のOAuth authorize画面へ飛ぶ）。 */
  navigate?: (url: string) => void;
}

type PanelState =
  | { phase: 'idle' }
  | { phase: 'starting'; provider: ExternalIdentityLinkProvider }
  | { phase: 'error'; provider: ExternalIdentityLinkProvider; message: string };

const PROVIDERS: readonly ExternalIdentityLinkProvider[] = ['line', 'google'];

function defaultNavigate(url: string): void {
  window.location.href = url;
}

export function IdentityLinkPanel({ locale, status, transport, navigate = defaultNavigate }: IdentityLinkPanelProps) {
  const [state, setState] = useState<PanelState>({ phase: 'idle' });

  const handleClick = (provider: ExternalIdentityLinkProvider) => {
    setState({ phase: 'starting', provider });
    transport.start(provider).then(
      ({ redirectUrl }) => navigate(redirectUrl),
      (error: unknown) => {
        const code = error instanceof IdentityLinkTransportError ? error.code : 'IDENTITY_LINK_UNAVAILABLE';
        setState({ phase: 'error', provider, message: identityLinkErrorMessage(locale, code) });
      },
    );
  };

  return (
    <div className="identity-link-panel">
      <div className="identity-link-buttons">
        {PROVIDERS.map((provider) => (
          <button
            key={provider}
            type="button"
            className={`big-btn secondary slim identity-link-button ${provider}`}
            onClick={() => handleClick(provider)}
            disabled={state.phase === 'starting'}
          >
            {state.phase === 'starting' && state.provider === provider
              ? identityLinkMessage(locale, 'starting')
              : identityLinkButtonLabel(locale, provider)}
          </button>
        ))}
      </div>
      {state.phase === 'error' && (
        <p className="identity-link-status error" role="alert">{state.message}</p>
      )}
      {status.kind === 'success' && (
        <p className="identity-link-status success" role="status">{identityLinkMessage(locale, 'success')}</p>
      )}
      {status.kind === 'error' && (
        <p className="identity-link-status error" role="alert">{identityLinkErrorMessage(locale, status.code)}</p>
      )}
    </div>
  );
}
