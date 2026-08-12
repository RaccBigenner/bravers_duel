/**
 * OLG-112: `identityLinkCallback.ts`が返す`IdentityLinkCallbackStatus`を画面表示用の文言へ変換する。
 * `Record<IdentityLinkCallbackErrorCode, string>`で持つため、serverのErrorCodeが増えて
 * `IdentityLinkCallbackErrorCode`型に追加されるとここがコンパイルエラーになる
 * （文言の抜け＝「未設定・失敗時のエラー文言を全パターン表示する」という要件を型で強制する）。
 * transport.start()失敗時の文言（AccountLink.tsx内のERROR_MESSAGES、SESSION_REQUIRED等）とは
 * コード体系が別（こちらはcallback redirectのcode、あちらはstart API呼び出しのcode）だが、
 * 重なるcode（PROVIDER_ALREADY_LINKED/PROVIDER_LINK_UNAVAILABLE/IDENTITY_LINK_UNAVAILABLE）は
 * 同じ文言に揃える。
 */
import type {
  ExternalIdentityProvider,
  IdentityLinkCallbackErrorCode,
  IdentityLinkCallbackStatus,
} from './identityLinkCallback';

const PROVIDER_LABELS: Record<ExternalIdentityProvider, string> = {
  line: 'LINE',
  google: 'Google',
};

/** 「もう一度お試しください」を毎回書き直さないための共通末尾。 */
const RETRY = 'もう一度お試しください。';

/** provider設定がまだ整っていない（実クライアント未登録など）ことを示す文言。「未設定」に対応する。 */
const PROVIDER_NOT_CONFIGURED = 'この連携は現在準備中です。しばらくしてからお試しください。';

/** 通信/一時的な失敗（サーバー側の問題）を示す共通文言。 */
const TEMPORARY_FAILURE = `通信エラーが発生しました。${RETRY}`;

/** 認証情報そのものの検証に失敗した（改竄・不整合）ことを示す共通文言。 */
const VERIFICATION_FAILURE = `連携情報の確認に失敗しました。${RETRY}`;

/** 時間切れ（stateやOIDCトークンの期限）を示す共通文言。 */
const EXPIRED = `連携の有効期限が切れました。${RETRY}`;

const ERROR_MESSAGES: Record<IdentityLinkCallbackErrorCode, string> = {
  PROVIDER_DENIED: '連携がキャンセルされました。',
  AUTH_CALLBACK_INVALID: VERIFICATION_FAILURE,
  PROVIDER_LINK_UNAVAILABLE: PROVIDER_NOT_CONFIGURED,
  LINK_ATTEMPT_NOT_FOUND: EXPIRED,
  IDENTITY_LINK_UNAVAILABLE: TEMPORARY_FAILURE,
  PROVIDER_CONFIG_INVALID: PROVIDER_NOT_CONFIGURED,
  PROVIDER_REQUEST_FAILED: TEMPORARY_FAILURE,
  PROVIDER_RESPONSE_INVALID: TEMPORARY_FAILURE,
  PROVIDER_JWKS_KEY_NOT_FOUND: VERIFICATION_FAILURE,
  PROVIDER_TOKEN_EXCHANGE_REJECTED: `連携が拒否されました。${RETRY}`,
  OIDC_CONFIG_INVALID: PROVIDER_NOT_CONFIGURED,
  OIDC_TOKEN_MALFORMED: VERIFICATION_FAILURE,
  OIDC_ALG_UNSUPPORTED: VERIFICATION_FAILURE,
  OIDC_SIGNATURE_INVALID: VERIFICATION_FAILURE,
  OIDC_CLAIMS_INVALID: VERIFICATION_FAILURE,
  OIDC_ISSUER_MISMATCH: VERIFICATION_FAILURE,
  OIDC_AUDIENCE_MISMATCH: VERIFICATION_FAILURE,
  OIDC_NONCE_MISMATCH: EXPIRED,
  OIDC_EXPIRED: EXPIRED,
  OIDC_NOT_YET_VALID: VERIFICATION_FAILURE,
  IDENTITY_LINK_STORE_CONFIG_INVALID: PROVIDER_NOT_CONFIGURED,
  IDENTITY_LINK_STORE_UNAVAILABLE: TEMPORARY_FAILURE,
  IDENTITY_LINK_STORE_RESPONSE_INVALID: TEMPORARY_FAILURE,
  PROVIDER_ALREADY_LINKED: 'このアカウントはすでに連携済みです。',
  INVALID_LINK_ATTEMPT_INPUT: VERIFICATION_FAILURE,
  IDENTITY_ALREADY_LINKED_ELSEWHERE: 'このアカウントは別のプレイヤーですでに使われています。',
  UNKNOWN: `連携に失敗しました。${RETRY}`,
};

export type IdentityLinkDisplayMessage =
  | { readonly kind: 'success'; readonly text: string }
  | { readonly kind: 'error'; readonly text: string };

/**
 * `status.kind === 'none'`（callback由来のqueryが無い＝いつもの画面）は表示するものが無いのでnull。
 * successはprovider名込みで祝辞、errorはcodeから固定文言を引く（provider名は含めない＝
 * provider自体が壊れて`null`のケースがあるため、文言側では常に成立する言い回しにする）。
 */
export function identityLinkStatusMessage(
  status: IdentityLinkCallbackStatus,
): IdentityLinkDisplayMessage | null {
  if (status.kind === 'none') return null;
  if (status.kind === 'success') {
    return { kind: 'success', text: `${PROVIDER_LABELS[status.provider]}と連携しました。` };
  }
  return { kind: 'error', text: ERROR_MESSAGES[status.code] };
}
