import { describe, expect, it } from 'vitest';
import {
  parseIdentityLinkCallbackStatus,
  stripIdentityLinkCallbackParams,
} from '../src/online/identityLinkCallback';

describe('OLG-112: identityLinkCallback', () => {
  describe('parseIdentityLinkCallbackStatus', () => {
    it('queryが無ければnone', () => {
      expect(parseIdentityLinkCallbackStatus('')).toEqual({ kind: 'none' });
      expect(parseIdentityLinkCallbackStatus('?foo=bar')).toEqual({ kind: 'none' });
    });

    it('identityLink=success かつ providerが有効ならsuccessへ変換する（google/line両方）', () => {
      expect(parseIdentityLinkCallbackStatus('?identityLink=success&provider=google')).toEqual({
        kind: 'success',
        provider: 'google',
      });
      expect(parseIdentityLinkCallbackStatus('?identityLink=success&provider=line')).toEqual({
        kind: 'success',
        provider: 'line',
      });
    });

    it('先頭の?が無くても同じ結果になる', () => {
      expect(parseIdentityLinkCallbackStatus('identityLink=success&provider=line')).toEqual({
        kind: 'success',
        provider: 'line',
      });
    });

    it('successなのにproviderが欠けている/不正なら改竄とみなしnoneへfail closedする', () => {
      expect(parseIdentityLinkCallbackStatus('?identityLink=success')).toEqual({ kind: 'none' });
      expect(
        parseIdentityLinkCallbackStatus('?identityLink=success&provider=twitter'),
      ).toEqual({ kind: 'none' });
    });

    it('identityLink=error かつ既知のcodeならerrorへ変換する', () => {
      expect(
        parseIdentityLinkCallbackStatus('?identityLink=error&provider=google&code=PROVIDER_DENIED'),
      ).toEqual({ kind: 'error', provider: 'google', code: 'PROVIDER_DENIED' });
      expect(
        parseIdentityLinkCallbackStatus('?identityLink=error&provider=line&code=OIDC_NONCE_MISMATCH'),
      ).toEqual({ kind: 'error', provider: 'line', code: 'OIDC_NONCE_MISMATCH' });
      expect(
        parseIdentityLinkCallbackStatus(
          '?identityLink=error&provider=google&code=IDENTITY_ALREADY_LINKED_ELSEWHERE',
        ),
      ).toEqual({ kind: 'error', provider: 'google', code: 'IDENTITY_ALREADY_LINKED_ELSEWHERE' });
    });

    it('errorなのにcodeが未知/欠けているならUNKNOWNへ倒すが、エラー自体は握りつぶさない', () => {
      expect(parseIdentityLinkCallbackStatus('?identityLink=error&provider=google')).toEqual({
        kind: 'error',
        provider: 'google',
        code: 'UNKNOWN',
      });
      expect(
        parseIdentityLinkCallbackStatus('?identityLink=error&provider=google&code=SOMETHING_NEW'),
      ).toEqual({ kind: 'error', provider: 'google', code: 'UNKNOWN' });
    });

    it('errorでprovider自体が壊れていてもcodeは活かしprovider: nullで返す', () => {
      expect(
        parseIdentityLinkCallbackStatus('?identityLink=error&code=AUTH_CALLBACK_INVALID'),
      ).toEqual({ kind: 'error', provider: null, code: 'AUTH_CALLBACK_INVALID' });
      expect(
        parseIdentityLinkCallbackStatus(
          '?identityLink=error&provider=twitter&code=AUTH_CALLBACK_INVALID',
        ),
      ).toEqual({ kind: 'error', provider: null, code: 'AUTH_CALLBACK_INVALID' });
    });

    it('identityLinkが未知の値ならnone', () => {
      expect(
        parseIdentityLinkCallbackStatus('?identityLink=pending&provider=google'),
      ).toEqual({ kind: 'none' });
    });

    it('他機能のqueryが混ざっていても無視する', () => {
      expect(
        parseIdentityLinkCallbackStatus('?utm_source=x&identityLink=success&provider=line&ref=y'),
      ).toEqual({ kind: 'success', provider: 'line' });
    });
  });

  describe('stripIdentityLinkCallbackParams', () => {
    it('identityLink/provider/codeだけを消し、他は残す', () => {
      expect(
        stripIdentityLinkCallbackParams(
          '?identityLink=error&provider=google&code=PROVIDER_DENIED&ref=share',
        ),
      ).toBe('?ref=share');
    });

    it('対象parameterしか無ければ空文字になる', () => {
      expect(stripIdentityLinkCallbackParams('?identityLink=success&provider=line')).toBe('');
    });

    it('対象parameterが無ければ空文字になる（他queryも無い場合）', () => {
      expect(stripIdentityLinkCallbackParams('')).toBe('');
    });

    it('対象外のqueryのみなら変えない', () => {
      expect(stripIdentityLinkCallbackParams('?foo=bar')).toBe('?foo=bar');
    });
  });
});
