import { describe, expect, it } from 'vitest';
import {
  IDENTITY_LINK_MESSAGE_KEYS,
  identityLinkButtonLabel,
  identityLinkErrorMessage,
  identityLinkMessages,
  type IdentityLinkErrorCode,
} from '../src/online/identityLinkMessages';

// identityLinkCallback.tsのKNOWN_ERROR_CODES + transport専用のSESSION_REQUIRED/NETWORK。
// controller/provider/store側にcodeが増減したら、この一覧とidentityLinkMessages.tsの
// exhaustive switchの両方を直す（片方だけ直すとこのtestが落ちる）。
const ALL_ERROR_CODES: readonly IdentityLinkErrorCode[] = [
  'SESSION_REQUIRED',
  'NETWORK',
  'PROVIDER_DENIED',
  'AUTH_CALLBACK_INVALID',
  'PROVIDER_LINK_UNAVAILABLE',
  'LINK_ATTEMPT_NOT_FOUND',
  'IDENTITY_LINK_UNAVAILABLE',
  'PROVIDER_CONFIG_INVALID',
  'PROVIDER_REQUEST_FAILED',
  'PROVIDER_RESPONSE_INVALID',
  'PROVIDER_JWKS_KEY_NOT_FOUND',
  'PROVIDER_TOKEN_EXCHANGE_REJECTED',
  'OIDC_CONFIG_INVALID',
  'OIDC_TOKEN_MALFORMED',
  'OIDC_ALG_UNSUPPORTED',
  'OIDC_SIGNATURE_INVALID',
  'OIDC_CLAIMS_INVALID',
  'OIDC_ISSUER_MISMATCH',
  'OIDC_AUDIENCE_MISMATCH',
  'OIDC_NONCE_MISMATCH',
  'OIDC_EXPIRED',
  'OIDC_NOT_YET_VALID',
  'IDENTITY_LINK_STORE_CONFIG_INVALID',
  'IDENTITY_LINK_STORE_UNAVAILABLE',
  'IDENTITY_LINK_STORE_RESPONSE_INVALID',
  'PROVIDER_ALREADY_LINKED',
  'INVALID_LINK_ATTEMPT_INPUT',
  'IDENTITY_ALREADY_LINKED_ELSEWHERE',
  'UNKNOWN',
];

describe('OLG-112: identityLinkMessages', () => {
  it('ja-JPとenで同じkeyを持ち、空の翻訳を許さない', () => {
    const japanese = identityLinkMessages('ja-JP');
    const english = identityLinkMessages('en');
    const japaneseKeys = Object.keys(japanese).sort();
    const englishKeys = Object.keys(english).sort();

    expect(englishKeys).toEqual(japaneseKeys);
    expect([...IDENTITY_LINK_MESSAGE_KEYS].sort()).toEqual(japaneseKeys);
    for (const key of IDENTITY_LINK_MESSAGE_KEYS) {
      expect(japanese[key].trim()).not.toBe('');
      expect(english[key].trim()).not.toBe('');
    }
  });

  it('LINE/Googleの連携ボタン文言をja-JP/enで持つ', () => {
    expect(identityLinkButtonLabel('ja-JP', 'line')).toBe('LINEで連携する');
    expect(identityLinkButtonLabel('ja-JP', 'google')).toBe('Googleで連携する');
    expect(identityLinkButtonLabel('en', 'line')).not.toBe('');
    expect(identityLinkButtonLabel('en', 'google')).not.toBe('');
  });

  it('controller/provider/storeが返し得る全errorコード（+SESSION_REQUIRED/NETWORK）を、両localeで空でない文言に変換する', () => {
    for (const code of ALL_ERROR_CODES) {
      expect(identityLinkErrorMessage('ja-JP', code).trim()).not.toBe('');
      expect(identityLinkErrorMessage('en', code).trim()).not.toBe('');
    }
  });

  it('未設定(PROVIDER_LINK_UNAVAILABLE)と実際の失敗(PROVIDER_DENIED)は別の文言になる', () => {
    expect(identityLinkErrorMessage('ja-JP', 'PROVIDER_LINK_UNAVAILABLE')).not.toBe(
      identityLinkErrorMessage('ja-JP', 'PROVIDER_DENIED'),
    );
  });
});
