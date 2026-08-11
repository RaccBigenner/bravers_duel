import { describe, expect, it } from 'vitest';
import {
  ExternalIdentityLinkError,
  generateLinkAttemptToken,
  generatePkceCodeVerifier,
  pkceCodeChallengeS256,
  verifyOidcIdToken,
} from '../src/auth/externalIdentityLinking';

const textEncoder = new TextEncoder();

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const value of bytes) binary += String.fromCharCode(value);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

function base64UrlJson(value: unknown): string {
  return base64Url(textEncoder.encode(JSON.stringify(value)));
}

async function signRs256(
  headerJson: Record<string, unknown>,
  payloadJson: Record<string, unknown>,
): Promise<{ token: string; publicKeyJwk: JsonWebKey }> {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const headerB64 = base64UrlJson(headerJson);
  const payloadB64 = base64UrlJson(payloadJson);
  const signingInput = textEncoder.encode(`${headerB64}.${payloadB64}`);
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keyPair.privateKey, signingInput);
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  return { token: `${headerB64}.${payloadB64}.${base64Url(new Uint8Array(signature))}`, publicKeyJwk };
}

async function signEs256(
  headerJson: Record<string, unknown>,
  payloadJson: Record<string, unknown>,
): Promise<{ token: string; publicKeyJwk: JsonWebKey }> {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const headerB64 = base64UrlJson(headerJson);
  const payloadB64 = base64UrlJson(payloadJson);
  const signingInput = textEncoder.encode(`${headerB64}.${payloadB64}`);
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keyPair.privateKey, signingInput);
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  return { token: `${headerB64}.${payloadB64}.${base64Url(new Uint8Array(signature))}`, publicKeyJwk };
}

const NOW = 1_800_000_000;
const ISSUER = 'https://accounts.google.com';
const AUDIENCE = 'test-client-id.apps.googleusercontent.com';
const NONCE = 'nonce-abc-123';

function basePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: 'google-subject-42',
    nonce: NONCE,
    iat: NOW - 10,
    exp: NOW + 3600,
    email: 'player@example.com',
    email_verified: true,
    ...overrides,
  };
}

describe('OLG-112 external identity linking - PKCE', () => {
  it('code_verifierは32バイトCSPRNGのbase64url表現で43文字になる', () => {
    const verifier = generatePkceCodeVerifier((bytes) => {
      bytes.set(Array.from({ length: 32 }, (_, index) => index));
      return bytes;
    });
    expect(verifier).toBe('AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8');
    expect(verifier).toHaveLength(43);
  });

  it('RFC 7636 Appendix Bのknown-answerでS256 challengeを固定する', async () => {
    const challenge = await pkceCodeChallengeS256(
      'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
    );
    expect(challenge).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it('不正な形のverifierをchallenge計算前に拒否する', async () => {
    await expect(pkceCodeChallengeS256('short')).rejects.toBeInstanceOf(ExternalIdentityLinkError);
  });

  it('state/nonceは同じ32バイト形式のopaque tokenになる', () => {
    const token = generateLinkAttemptToken((bytes) => {
      bytes.fill(7);
      return bytes;
    });
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe('OLG-112 external identity linking - id_token検証', () => {
  it('RS256の正規id_tokenからissuer/subjectを確定する', async () => {
    const { token, publicKeyJwk } = await signRs256(
      { alg: 'RS256', typ: 'JWT' },
      basePayload(),
    );
    const result = await verifyOidcIdToken({
      idToken: token,
      expectedIssuer: ISSUER,
      expectedAudience: AUDIENCE,
      expectedNonce: NONCE,
      provider: 'google',
      publicKeyJwk,
      nowEpochSeconds: NOW,
    });
    expect(result).toEqual({
      provider: 'google',
      issuer: ISSUER,
      subject: 'google-subject-42',
      audience: AUDIENCE,
      expiresAtEpochSeconds: NOW + 3600,
      email: 'player@example.com',
      emailVerified: true,
    });
  });

  it('ES256の正規id_tokenも検証できる', async () => {
    const { token, publicKeyJwk } = await signEs256(
      { alg: 'ES256', typ: 'JWT' },
      basePayload({ iss: 'https://access.line.me', aud: 'line-channel-id', sub: 'line-subject-9' }),
    );
    const result = await verifyOidcIdToken({
      idToken: token,
      expectedIssuer: 'https://access.line.me',
      expectedAudience: 'line-channel-id',
      expectedNonce: NONCE,
      provider: 'line',
      publicKeyJwk,
      nowEpochSeconds: NOW,
    });
    expect(result.issuer).toBe('https://access.line.me');
    expect(result.subject).toBe('line-subject-9');
  });

  it('alg=noneは署名検証前に拒否する', async () => {
    const headerB64 = base64UrlJson({ alg: 'none', typ: 'JWT' });
    const payloadB64 = base64UrlJson(basePayload());
    const token = `${headerB64}.${payloadB64}.${base64Url(new Uint8Array(1))}`;
    await expect(
      verifyOidcIdToken({
        idToken: token,
        expectedIssuer: ISSUER,
        expectedAudience: AUDIENCE,
        expectedNonce: NONCE,
        provider: 'google',
        publicKeyJwk: { kty: 'oct' } as JsonWebKey,
        nowEpochSeconds: NOW,
      }),
    ).rejects.toMatchObject({ code: 'OIDC_ALG_UNSUPPORTED' });
  });

  it('alg=HS256のような対称鍵claimも拒否する', async () => {
    const headerB64 = base64UrlJson({ alg: 'HS256', typ: 'JWT' });
    const payloadB64 = base64UrlJson(basePayload());
    const token = `${headerB64}.${payloadB64}.${base64Url(new Uint8Array(32))}`;
    await expect(
      verifyOidcIdToken({
        idToken: token,
        expectedIssuer: ISSUER,
        expectedAudience: AUDIENCE,
        expectedNonce: NONCE,
        provider: 'google',
        publicKeyJwk: { kty: 'oct' } as JsonWebKey,
        nowEpochSeconds: NOW,
      }),
    ).rejects.toMatchObject({ code: 'OIDC_ALG_UNSUPPORTED' });
  });

  it('payload改ざんは署名不一致として拒否する', async () => {
    const { token, publicKeyJwk } = await signRs256({ alg: 'RS256', typ: 'JWT' }, basePayload());
    const [headerB64, , signatureB64] = token.split('.');
    const tamperedPayloadB64 = base64UrlJson(basePayload({ sub: 'attacker-subject' }));
    const tampered = `${headerB64}.${tamperedPayloadB64}.${signatureB64}`;
    await expect(
      verifyOidcIdToken({
        idToken: tampered,
        expectedIssuer: ISSUER,
        expectedAudience: AUDIENCE,
        expectedNonce: NONCE,
        provider: 'google',
        publicKeyJwk,
        nowEpochSeconds: NOW,
      }),
    ).rejects.toMatchObject({ code: 'OIDC_SIGNATURE_INVALID' });
  });

  it('issuer不一致を拒否する', async () => {
    const { token, publicKeyJwk } = await signRs256(
      { alg: 'RS256', typ: 'JWT' },
      basePayload({ iss: 'https://evil.example' }),
    );
    await expect(
      verifyOidcIdToken({
        idToken: token,
        expectedIssuer: ISSUER,
        expectedAudience: AUDIENCE,
        expectedNonce: NONCE,
        provider: 'google',
        publicKeyJwk,
        nowEpochSeconds: NOW,
      }),
    ).rejects.toMatchObject({ code: 'OIDC_ISSUER_MISMATCH' });
  });

  it('audience不一致を拒否する', async () => {
    const { token, publicKeyJwk } = await signRs256(
      { alg: 'RS256', typ: 'JWT' },
      basePayload({ aud: 'other-client-id' }),
    );
    await expect(
      verifyOidcIdToken({
        idToken: token,
        expectedIssuer: ISSUER,
        expectedAudience: AUDIENCE,
        expectedNonce: NONCE,
        provider: 'google',
        publicKeyJwk,
        nowEpochSeconds: NOW,
      }),
    ).rejects.toMatchObject({ code: 'OIDC_AUDIENCE_MISMATCH' });
  });

  it('複数audienceでazpが期待値と違えば拒否する', async () => {
    const { token, publicKeyJwk } = await signRs256(
      { alg: 'RS256', typ: 'JWT' },
      basePayload({ aud: [AUDIENCE, 'another-aud'], azp: 'another-aud' }),
    );
    await expect(
      verifyOidcIdToken({
        idToken: token,
        expectedIssuer: ISSUER,
        expectedAudience: AUDIENCE,
        expectedNonce: NONCE,
        provider: 'google',
        publicKeyJwk,
        nowEpochSeconds: NOW,
      }),
    ).rejects.toMatchObject({ code: 'OIDC_AUDIENCE_MISMATCH' });
  });

  it('nonce不一致を拒否する', async () => {
    const { token, publicKeyJwk } = await signRs256(
      { alg: 'RS256', typ: 'JWT' },
      basePayload({ nonce: 'wrong-nonce' }),
    );
    await expect(
      verifyOidcIdToken({
        idToken: token,
        expectedIssuer: ISSUER,
        expectedAudience: AUDIENCE,
        expectedNonce: NONCE,
        provider: 'google',
        publicKeyJwk,
        nowEpochSeconds: NOW,
      }),
    ).rejects.toMatchObject({ code: 'OIDC_NONCE_MISMATCH' });
  });

  it('期限切れtokenを拒否する', async () => {
    const { token, publicKeyJwk } = await signRs256(
      { alg: 'RS256', typ: 'JWT' },
      basePayload({ iat: NOW - 700, exp: NOW - 100 }),
    );
    await expect(
      verifyOidcIdToken({
        idToken: token,
        expectedIssuer: ISSUER,
        expectedAudience: AUDIENCE,
        expectedNonce: NONCE,
        provider: 'google',
        publicKeyJwk,
        nowEpochSeconds: NOW,
      }),
    ).rejects.toMatchObject({ code: 'OIDC_EXPIRED' });
  });

  it('iatが未来すぎるtokenを拒否する', async () => {
    const { token, publicKeyJwk } = await signRs256(
      { alg: 'RS256', typ: 'JWT' },
      basePayload({ iat: NOW + 1000, exp: NOW + 4000 }),
    );
    await expect(
      verifyOidcIdToken({
        idToken: token,
        expectedIssuer: ISSUER,
        expectedAudience: AUDIENCE,
        expectedNonce: NONCE,
        provider: 'google',
        publicKeyJwk,
        nowEpochSeconds: NOW,
      }),
    ).rejects.toMatchObject({ code: 'OIDC_NOT_YET_VALID' });
  });

  it('iatが古すぎるtoken（発行から10分超）を拒否する', async () => {
    const { token, publicKeyJwk } = await signRs256(
      { alg: 'RS256', typ: 'JWT' },
      basePayload({ iat: NOW - 700, exp: NOW + 3600 }),
    );
    await expect(
      verifyOidcIdToken({
        idToken: token,
        expectedIssuer: ISSUER,
        expectedAudience: AUDIENCE,
        expectedNonce: NONCE,
        provider: 'google',
        publicKeyJwk,
        nowEpochSeconds: NOW,
      }),
    ).rejects.toMatchObject({ code: 'OIDC_EXPIRED' });
  });

  it('segment数が3でないtokenをmalformedとして拒否する', async () => {
    await expect(
      verifyOidcIdToken({
        idToken: 'not-a-jwt',
        expectedIssuer: ISSUER,
        expectedAudience: AUDIENCE,
        expectedNonce: NONCE,
        provider: 'google',
        publicKeyJwk: { kty: 'oct' } as JsonWebKey,
        nowEpochSeconds: NOW,
      }),
    ).rejects.toMatchObject({ code: 'OIDC_TOKEN_MALFORMED' });
  });

  it('email claimが無い場合はnull/false扱いにする（メール一致で自動マージしない）', async () => {
    const { token, publicKeyJwk } = await signRs256(
      { alg: 'RS256', typ: 'JWT' },
      basePayload({ email: undefined, email_verified: undefined }),
    );
    const result = await verifyOidcIdToken({
      idToken: token,
      expectedIssuer: ISSUER,
      expectedAudience: AUDIENCE,
      expectedNonce: NONCE,
      provider: 'google',
      publicKeyJwk,
      nowEpochSeconds: NOW,
    });
    expect(result.email).toBeNull();
    expect(result.emailVerified).toBe(false);
  });
});
