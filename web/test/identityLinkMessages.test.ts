import { describe, expect, it } from 'vitest';
import { IDENTITY_LINK_CALLBACK_ERROR_CODES } from '../src/online/identityLinkCallback';
import { identityLinkStatusMessage } from '../src/online/identityLinkMessages';

describe('OLG-112: identityLinkMessages', () => {
  it('kind:noneは表示するものが無いのでnull', () => {
    expect(identityLinkStatusMessage({ kind: 'none' })).toBeNull();
  });

  it('successはprovider名を含む祝辞になる（google/line両方）', () => {
    expect(identityLinkStatusMessage({ kind: 'success', provider: 'google' })).toEqual({
      kind: 'success',
      text: 'Googleと連携しました。',
    });
    expect(identityLinkStatusMessage({ kind: 'success', provider: 'line' })).toEqual({
      kind: 'success',
      text: 'LINEと連携しました。',
    });
  });

  it('サーバーが返し得る全パターンのerror codeに文言があり、空文字にならない', () => {
    for (const code of IDENTITY_LINK_CALLBACK_ERROR_CODES) {
      const message = identityLinkStatusMessage({ kind: 'error', provider: 'line', code });
      expect(message?.kind).toBe('error');
      expect(message?.text.length).toBeGreaterThan(0);
    }
  });

  it('providerがnull（callback自体が壊れている）でも文言は成立する', () => {
    const message = identityLinkStatusMessage({
      kind: 'error',
      provider: null,
      code: 'AUTH_CALLBACK_INVALID',
    });
    expect(message?.text).not.toContain('null');
    expect(message?.text.length).toBeGreaterThan(0);
  });

  it('未設定系のcode（provider/OIDC/store configが未整備）は「準備中」文言に揃える', () => {
    const notConfiguredCodes = [
      'PROVIDER_LINK_UNAVAILABLE',
      'PROVIDER_CONFIG_INVALID',
      'OIDC_CONFIG_INVALID',
      'IDENTITY_LINK_STORE_CONFIG_INVALID',
    ] as const;
    for (const code of notConfiguredCodes) {
      const message = identityLinkStatusMessage({ kind: 'error', provider: 'line', code });
      expect(message?.text).toContain('準備中');
    }
  });

  it('既に連携済みcodeは重複連携である旨を明確に伝える', () => {
    const message = identityLinkStatusMessage({
      kind: 'error',
      provider: 'google',
      code: 'PROVIDER_ALREADY_LINKED',
    });
    expect(message?.text).toContain('連携済み');
  });

  it('未知のcode（UNKNOWN）でも空にならず失敗文言を出す', () => {
    const message = identityLinkStatusMessage({ kind: 'error', provider: 'line', code: 'UNKNOWN' });
    expect(message).toEqual({ kind: 'error', text: '連携に失敗しました。もう一度お試しください。' });
  });
});
