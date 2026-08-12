import type { OnlineLocale } from './recoveryMessages';
import type { ExternalIdentityLinkProvider } from './identityLinkTransport';
import type { IdentityLinkCallbackErrorCode } from './identityLinkCallback';

/**
 * OLG-112: 連携ボタン・成功/失敗表示の文言カタログ。callback（identityLinkCallback.ts）と
 * start transport（identityLinkTransport.ts）、どちらのerror codeもここ1箇所だけで文言化する。
 * 「未設定・失敗時のエラー文言を全パターン表示」の要件を満たすため、`identityLinkErrorMessageKey`は
 * exhaustive switch（default無し）にして、codeが増減したらここも直さないとビルドが落ちるようにする。
 */
export type IdentityLinkErrorCode = IdentityLinkCallbackErrorCode | 'SESSION_REQUIRED' | 'NETWORK';

const BUTTON_LABEL = {
  'ja-JP': { line: 'LINEで連携する', google: 'Googleで連携する' },
  en: { line: 'Link with LINE', google: 'Link with Google' },
} as const;

const messages = {
  'ja-JP': {
    starting: '連携先へ移動しています…',
    success: '連携が完了しました。アカウントが保護されました。',
    sessionRequired: 'ログイン状態を確認できませんでした。画面を再読み込みしてからもう一度お試しください。',
    network: '通信を確認できません。通信回復後にもう一度お試しください。',
    alreadyLinked: 'このアカウントは既に連携済み、または別のアカウントで使われています。',
    providerUnavailable: '現在この連携方法は利用できません。しばらくしてからお試しください。',
    denied: '連携がキャンセルされました。もう一度お試しください。',
    expiredAttempt: '連携の有効期限が切れました。もう一度お試しください。',
    providerNetworkError: '連携先サービスとの通信に失敗しました。もう一度お試しください。',
    tokenInvalid: '連携先からの応答を確認できませんでした。もう一度お試しください。',
    storeUnavailable: '連携処理に失敗しました。もう一度お試しください。',
    unknown: '連携に失敗しました。もう一度お試しください。',
  },
  en: {
    starting: 'Redirecting…',
    success: 'Linking complete. Your account is now protected.',
    sessionRequired: 'We could not verify your session. Reload the page and try again.',
    network: 'You appear to be offline. Reconnect and try again.',
    alreadyLinked: 'This account is already linked, or is linked to a different account.',
    providerUnavailable: 'This linking method is unavailable right now. Try again later.',
    denied: 'Linking was cancelled. Try again.',
    expiredAttempt: 'The linking attempt expired. Try again.',
    providerNetworkError: 'Could not reach the linking provider. Try again.',
    tokenInvalid: 'Could not verify the response from the provider. Try again.',
    storeUnavailable: 'Linking failed. Try again.',
    unknown: 'Linking failed. Try again.',
  },
} as const;

export type IdentityLinkMessageKey = keyof (typeof messages)['ja-JP'];
export const IDENTITY_LINK_MESSAGE_KEYS = Object.freeze(
  Object.keys(messages['ja-JP']) as IdentityLinkMessageKey[],
);

export function identityLinkMessages(locale: OnlineLocale): (typeof messages)['ja-JP'] | (typeof messages)['en'] {
  return messages[locale];
}

export function identityLinkMessage(locale: OnlineLocale, key: IdentityLinkMessageKey): string {
  return messages[locale][key];
}

export function identityLinkButtonLabel(locale: OnlineLocale, provider: ExternalIdentityLinkProvider): string {
  return BUTTON_LABEL[locale][provider];
}

function identityLinkErrorMessageKey(code: IdentityLinkErrorCode): IdentityLinkMessageKey {
  switch (code) {
    case 'SESSION_REQUIRED':
      return 'sessionRequired';
    case 'NETWORK':
      return 'network';
    case 'PROVIDER_ALREADY_LINKED':
    case 'IDENTITY_ALREADY_LINKED_ELSEWHERE':
    case 'INVALID_LINK_ATTEMPT_INPUT':
      return 'alreadyLinked';
    case 'PROVIDER_LINK_UNAVAILABLE':
    case 'PROVIDER_CONFIG_INVALID':
    case 'OIDC_CONFIG_INVALID':
    case 'IDENTITY_LINK_STORE_CONFIG_INVALID':
      return 'providerUnavailable';
    case 'PROVIDER_DENIED':
      return 'denied';
    case 'AUTH_CALLBACK_INVALID':
    case 'LINK_ATTEMPT_NOT_FOUND':
      return 'expiredAttempt';
    case 'PROVIDER_REQUEST_FAILED':
    case 'PROVIDER_RESPONSE_INVALID':
    case 'PROVIDER_JWKS_KEY_NOT_FOUND':
    case 'PROVIDER_TOKEN_EXCHANGE_REJECTED':
      return 'providerNetworkError';
    case 'OIDC_TOKEN_MALFORMED':
    case 'OIDC_ALG_UNSUPPORTED':
    case 'OIDC_SIGNATURE_INVALID':
    case 'OIDC_CLAIMS_INVALID':
    case 'OIDC_ISSUER_MISMATCH':
    case 'OIDC_AUDIENCE_MISMATCH':
    case 'OIDC_NONCE_MISMATCH':
    case 'OIDC_EXPIRED':
    case 'OIDC_NOT_YET_VALID':
      return 'tokenInvalid';
    case 'IDENTITY_LINK_STORE_UNAVAILABLE':
    case 'IDENTITY_LINK_STORE_RESPONSE_INVALID':
    case 'IDENTITY_LINK_UNAVAILABLE':
      return 'storeUnavailable';
    case 'UNKNOWN':
      return 'unknown';
  }
}

export function identityLinkErrorMessage(locale: OnlineLocale, code: IdentityLinkErrorCode): string {
  return identityLinkMessage(locale, identityLinkErrorMessageKey(code));
}
