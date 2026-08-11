/**
 * OLG-112: 匿名accountへLINE/Googleの外部IDをlinkするための、network/DBを持たない純粋層。
 * 設計8.3/8.4: 内部IDはaccount_id、外部IDは(issuer, subject)で一意。メール一致での自動マージはしない。
 * OAuth/OIDCはAuthorization Code + PKCEとし、state/nonce/issuer/audience/署名/期限をここで検証する。
 * JWKS取得・kid解決・DB永続化・controller配線は別モジュール（後続child task）が担う。
 */

const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MAX_JWT_BYTES = 16_384;
const MAX_SEGMENT_BYTES = 12_000;
/** OIDC iat/expのclock skew許容とtoken鮮度の上限。bootstrapと同じ10分感覚に揃える。 */
const CLOCK_SKEW_SECONDS = 60;
const MAX_TOKEN_AGE_SECONDS = 600;
const SUPPORTED_ALGORITHMS = ['RS256', 'ES256'] as const;
type SupportedAlgorithm = (typeof SUPPORTED_ALGORITHMS)[number];

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export type ExternalIdentityProvider = 'google' | 'line';

export type ExternalIdentityLinkErrorCode =
  | 'OIDC_CONFIG_INVALID'
  | 'OIDC_TOKEN_MALFORMED'
  | 'OIDC_ALG_UNSUPPORTED'
  | 'OIDC_SIGNATURE_INVALID'
  | 'OIDC_CLAIMS_INVALID'
  | 'OIDC_ISSUER_MISMATCH'
  | 'OIDC_AUDIENCE_MISMATCH'
  | 'OIDC_NONCE_MISMATCH'
  | 'OIDC_EXPIRED'
  | 'OIDC_NOT_YET_VALID';

export class ExternalIdentityLinkError extends Error {
  constructor(public readonly code: ExternalIdentityLinkErrorCode) {
    super(code);
    this.name = 'ExternalIdentityLinkError';
  }
}

export interface VerifiedExternalIdentity {
  readonly provider: ExternalIdentityProvider;
  /** OIDC issuer claimそのもの。(issuer, subject)がexternal_identityの一意keyになる。 */
  readonly issuer: string;
  readonly subject: string;
  readonly audience: string;
  readonly expiresAtEpochSeconds: number;
  readonly email: string | null;
  readonly emailVerified: boolean;
}

export interface OidcIdTokenVerificationParams {
  readonly idToken: string;
  readonly expectedIssuer: string;
  readonly expectedAudience: string;
  readonly expectedNonce: string;
  readonly provider: ExternalIdentityProvider;
  /** kid解決済みのIdP公開鍵。alg/hashは呼び出し側でheaderと突き合わせ済みである必要はない。 */
  readonly publicKeyJwk: JsonWebKey;
  readonly nowEpochSeconds: number;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const value of bytes) binary += String.fromCharCode(value);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

function base64UrlToBytes(value: string): Uint8Array {
  if (typeof value !== 'string' || value.length === 0 || /[^A-Za-z0-9_-]/.test(value)) {
    throw new ExternalIdentityLinkError('OIDC_TOKEN_MALFORMED');
  }
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const padding = (4 - (padded.length % 4)) % 4;
  let binary: string;
  try {
    binary = atob(padded + '='.repeat(padding));
  } catch {
    throw new ExternalIdentityLinkError('OIDC_TOKEN_MALFORMED');
  }
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return Uint8Array.from(bytes).buffer;
}

function parseJsonSegment(bytes: Uint8Array): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(textDecoder.decode(bytes));
  } catch {
    throw new ExternalIdentityLinkError('OIDC_TOKEN_MALFORMED');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ExternalIdentityLinkError('OIDC_TOKEN_MALFORMED');
  }
  return value as Record<string, unknown>;
}

/**
 * PKCE code_verifier（RFC 7636）。32バイトCSPRNGのbase64url表現は43文字で
 * unreserved charsetへ収まり、そのまま最小要件43〜128文字を満たす。
 */
export function generatePkceCodeVerifier(
  fillRandom: (bytes: Uint8Array) => Uint8Array = (bytes) => crypto.getRandomValues(bytes),
): string {
  const bytes = new Uint8Array(TOKEN_BYTES);
  if (fillRandom(bytes) !== bytes) {
    throw new ExternalIdentityLinkError('OIDC_CONFIG_INVALID');
  }
  return bytesToBase64Url(bytes);
}

export async function pkceCodeChallengeS256(codeVerifier: string): Promise<string> {
  if (!TOKEN_PATTERN.test(codeVerifier)) {
    throw new ExternalIdentityLinkError('OIDC_CONFIG_INVALID');
  }
  const digest = await crypto.subtle.digest('SHA-256', toArrayBuffer(textEncoder.encode(codeVerifier)));
  return bytesToBase64Url(new Uint8Array(digest));
}

/** OAuth stateとOIDC nonceは同じ形（32バイトCSPRNGのbase64url）で足りる。用途はcaller側で分離する。 */
export function generateLinkAttemptToken(
  fillRandom: (bytes: Uint8Array) => Uint8Array = (bytes) => crypto.getRandomValues(bytes),
): string {
  const bytes = new Uint8Array(TOKEN_BYTES);
  if (fillRandom(bytes) !== bytes) {
    throw new ExternalIdentityLinkError('OIDC_CONFIG_INVALID');
  }
  return bytesToBase64Url(bytes);
}

function importVerifyKey(alg: SupportedAlgorithm, jwk: JsonWebKey): Promise<CryptoKey> {
  if (alg === 'RS256') {
    return crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
  }
  return crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  );
}

function verifyAlgorithm(alg: SupportedAlgorithm): AlgorithmIdentifier | EcdsaParams {
  return alg === 'RS256' ? 'RSASSA-PKCS1-v1_5' : { name: 'ECDSA', hash: 'SHA-256' };
}

function requireNonEmptyString(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ExternalIdentityLinkError('OIDC_CLAIMS_INVALID');
  }
  return value;
}

/**
 * Authorization Code + PKCEで取得したid_tokenを検証し、(issuer, subject)を確定する。
 * kid解決・JWKS取得・トークン交換（code→id_token）は呼び出し側の責務。
 * algは'none'・HMAC系を含め RS256/ES256 以外を一切許可しないfail-closedのallowlistにする。
 */
export async function verifyOidcIdToken(
  params: OidcIdTokenVerificationParams,
): Promise<VerifiedExternalIdentity> {
  if (
    !params.expectedIssuer ||
    !params.expectedAudience ||
    !params.expectedNonce ||
    !Number.isSafeInteger(params.nowEpochSeconds) ||
    params.nowEpochSeconds < 1
  ) {
    throw new ExternalIdentityLinkError('OIDC_CONFIG_INVALID');
  }
  if (
    typeof params.idToken !== 'string' ||
    params.idToken.length === 0 ||
    params.idToken.length > MAX_JWT_BYTES
  ) {
    throw new ExternalIdentityLinkError('OIDC_TOKEN_MALFORMED');
  }

  const segments = params.idToken.split('.');
  if (
    segments.length !== 3 ||
    segments.some((segment) => segment.length === 0 || segment.length > MAX_SEGMENT_BYTES)
  ) {
    throw new ExternalIdentityLinkError('OIDC_TOKEN_MALFORMED');
  }
  const [headerB64, payloadB64, signatureB64] = segments as [string, string, string];

  const header = parseJsonSegment(base64UrlToBytes(headerB64));
  if (
    typeof header.alg !== 'string' ||
    !(SUPPORTED_ALGORITHMS as readonly string[]).includes(header.alg)
  ) {
    throw new ExternalIdentityLinkError('OIDC_ALG_UNSUPPORTED');
  }
  const alg = header.alg as SupportedAlgorithm;

  let verifyKey: CryptoKey;
  try {
    verifyKey = await importVerifyKey(alg, params.publicKeyJwk);
  } catch {
    throw new ExternalIdentityLinkError('OIDC_CONFIG_INVALID');
  }

  const signingInput = textEncoder.encode(`${headerB64}.${payloadB64}`);
  const signatureValid = await crypto.subtle.verify(
    verifyAlgorithm(alg),
    verifyKey,
    toArrayBuffer(base64UrlToBytes(signatureB64)),
    toArrayBuffer(signingInput),
  );
  if (!signatureValid) throw new ExternalIdentityLinkError('OIDC_SIGNATURE_INVALID');

  const payload = parseJsonSegment(base64UrlToBytes(payloadB64));

  const issuer = requireNonEmptyString(payload.iss);
  if (issuer !== params.expectedIssuer) {
    throw new ExternalIdentityLinkError('OIDC_ISSUER_MISMATCH');
  }

  const audienceClaim = payload.aud;
  const audienceList =
    typeof audienceClaim === 'string'
      ? [audienceClaim]
      : Array.isArray(audienceClaim) && audienceClaim.every((value) => typeof value === 'string')
        ? (audienceClaim as string[])
        : null;
  if (!audienceList || !audienceList.includes(params.expectedAudience)) {
    throw new ExternalIdentityLinkError('OIDC_AUDIENCE_MISMATCH');
  }
  if (audienceList.length > 1 && payload.azp !== params.expectedAudience) {
    throw new ExternalIdentityLinkError('OIDC_AUDIENCE_MISMATCH');
  }

  const nonce = requireNonEmptyString(payload.nonce);
  if (nonce !== params.expectedNonce) {
    throw new ExternalIdentityLinkError('OIDC_NONCE_MISMATCH');
  }

  if (!Number.isSafeInteger(payload.exp) || !Number.isSafeInteger(payload.iat)) {
    throw new ExternalIdentityLinkError('OIDC_CLAIMS_INVALID');
  }
  const exp = Number(payload.exp);
  const iat = Number(payload.iat);
  if (iat > params.nowEpochSeconds + CLOCK_SKEW_SECONDS) {
    throw new ExternalIdentityLinkError('OIDC_NOT_YET_VALID');
  }
  if (iat < params.nowEpochSeconds - MAX_TOKEN_AGE_SECONDS) {
    throw new ExternalIdentityLinkError('OIDC_EXPIRED');
  }
  if (exp <= params.nowEpochSeconds - CLOCK_SKEW_SECONDS) {
    throw new ExternalIdentityLinkError('OIDC_EXPIRED');
  }

  const subject = requireNonEmptyString(payload.sub);
  if (subject.length > 255 || /[\x00-\x1f\x7f]/.test(subject)) {
    throw new ExternalIdentityLinkError('OIDC_CLAIMS_INVALID');
  }

  const email =
    typeof payload.email === 'string' && payload.email.length > 0 && payload.email.length <= 320
      ? payload.email
      : null;
  const emailVerified = email !== null && payload.email_verified === true;

  return Object.freeze({
    provider: params.provider,
    issuer,
    subject,
    audience: params.expectedAudience,
    expiresAtEpochSeconds: exp,
    email,
    emailVerified,
  });
}
