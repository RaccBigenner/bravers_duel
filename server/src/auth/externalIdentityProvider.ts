/**
 * OLG-112: Google/LINEのOIDC provider向けnetwork層。
 * 固定のwell-known endpoint（discovery documentのfetchはしない、値は安定した公開URL）で
 * authorization URLを組み立て、JWKSからid_token検証用の公開鍵を選び、
 * Authorization Code + PKCEをid_tokenへ交換する。
 * id_tokenの署名・claims検証自体はexternalIdentityLinking.tsのverifyOidcIdTokenが行う。
 * ここではkidの選択とtoken exchangeの入出力整形だけを担う。
 */
import type { ExternalIdentityProvider } from './externalIdentityLinking';
import { createDeadlineFetch } from '../http/deadlineFetch';

export type ExternalIdentityProviderErrorCode =
  | 'PROVIDER_CONFIG_INVALID'
  | 'PROVIDER_REQUEST_FAILED'
  | 'PROVIDER_RESPONSE_INVALID'
  | 'PROVIDER_JWKS_KEY_NOT_FOUND'
  | 'PROVIDER_TOKEN_EXCHANGE_REJECTED';

export class ExternalIdentityProviderError extends Error {
  constructor(public readonly code: ExternalIdentityProviderErrorCode) {
    super(code);
    this.name = 'ExternalIdentityProviderError';
  }
}

interface OidcProviderConfig {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
  readonly scope: string;
}

/**
 * Google/LINEの公開OIDC設定値（2026-08時点、両providerとも安定運用中のURL）。
 * discovery document(`/.well-known/openid-configuration`)を都度fetchすると外部往復が1回増えるため、
 * 値が変わりにくいこの2 providerに限っては固定値を使う。providerが増えたらdiscovery fetchへ切り替える。
 */
const PROVIDER_CONFIG: Readonly<Record<ExternalIdentityProvider, OidcProviderConfig>> = Object.freeze({
  google: Object.freeze({
    issuer: 'https://accounts.google.com',
    authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenEndpoint: 'https://oauth2.googleapis.com/token',
    jwksUri: 'https://www.googleapis.com/oauth2/v3/certs',
    scope: 'openid email',
  }),
  line: Object.freeze({
    issuer: 'https://access.line.me',
    authorizationEndpoint: 'https://access.line.me/oauth2/v2.1/authorize',
    tokenEndpoint: 'https://api.line.me/oauth2/v2.1/token',
    jwksUri: 'https://api.line.me/oauth2/v2.1/certs',
    scope: 'openid email',
  }),
});

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MAX_JWKS_RESPONSE_BYTES = 65_536;
const MAX_TOKEN_RESPONSE_BYTES = 16_384;
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export function oidcProviderConfig(provider: ExternalIdentityProvider): OidcProviderConfig {
  const config = PROVIDER_CONFIG[provider];
  if (!config) throw new ExternalIdentityProviderError('PROVIDER_CONFIG_INVALID');
  return config;
}

function requireToken(value: string): string {
  if (!TOKEN_PATTERN.test(value)) {
    throw new ExternalIdentityProviderError('PROVIDER_CONFIG_INVALID');
  }
  return value;
}

function requireNonEmpty(value: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new ExternalIdentityProviderError('PROVIDER_CONFIG_INVALID');
  }
  return value;
}

function requireHttpsRedirect(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ExternalIdentityProviderError('PROVIDER_CONFIG_INVALID');
  }
  if (url.protocol !== 'https:' || url.search || url.hash) {
    throw new ExternalIdentityProviderError('PROVIDER_CONFIG_INVALID');
  }
  return value;
}

export interface AuthorizationUrlParams {
  provider: ExternalIdentityProvider;
  clientId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
}

/** state/nonce/PKCE code_challengeを既に持っている前提でauthorize URLを組み立てるだけの純粋関数。 */
export function buildAuthorizationUrl(params: AuthorizationUrlParams): string {
  const config = oidcProviderConfig(params.provider);
  const url = new URL(config.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', requireNonEmpty(params.clientId, 512));
  url.searchParams.set('redirect_uri', requireHttpsRedirect(params.redirectUri));
  url.searchParams.set('scope', config.scope);
  url.searchParams.set('state', requireToken(params.state));
  url.searchParams.set('nonce', requireToken(params.nonce));
  url.searchParams.set('code_challenge', requireToken(params.codeChallenge));
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

function base64UrlToBytes(value: string): Uint8Array {
  if (typeof value !== 'string' || value.length === 0 || /[^A-Za-z0-9_-]/.test(value)) {
    throw new ExternalIdentityProviderError('PROVIDER_RESPONSE_INVALID');
  }
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const padding = (4 - (padded.length % 4)) % 4;
  let binary: string;
  try {
    binary = atob(padded + '='.repeat(padding));
  } catch {
    throw new ExternalIdentityProviderError('PROVIDER_RESPONSE_INVALID');
  }
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/**
 * id_tokenのheaderだけを（署名検証なしで）読み、JWKSからkidに一致する鍵を選ぶための下読み。
 * ここで読んだclaimsは選鍵にしか使わない。実際の検証はverifyOidcIdTokenが署名込みで行う。
 */
function unverifiedJwtKid(idToken: string): string {
  if (typeof idToken !== 'string' || idToken.length === 0 || idToken.length > 16_384) {
    throw new ExternalIdentityProviderError('PROVIDER_RESPONSE_INVALID');
  }
  const segments = idToken.split('.');
  if (segments.length !== 3) throw new ExternalIdentityProviderError('PROVIDER_RESPONSE_INVALID');
  let header: unknown;
  try {
    header = JSON.parse(textDecoder.decode(base64UrlToBytes(segments[0] as string)));
  } catch {
    throw new ExternalIdentityProviderError('PROVIDER_RESPONSE_INVALID');
  }
  if (
    !header ||
    typeof header !== 'object' ||
    Array.isArray(header) ||
    typeof (header as Record<string, unknown>).kid !== 'string' ||
    (header as Record<string, unknown>).kid === ''
  ) {
    throw new ExternalIdentityProviderError('PROVIDER_RESPONSE_INVALID');
  }
  return (header as Record<string, unknown>).kid as string;
}

export interface ProviderNetworkOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function boundedDeadlineFetch(options: ProviderNetworkOptions): typeof fetch {
  return createDeadlineFetch(options.fetchImpl ?? fetch, {
    timeoutMs: options.timeoutMs ?? 7_000,
    signal: options.signal,
  });
}

async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const declaredLength = Number(response.headers.get('Content-Length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new ExternalIdentityProviderError('PROVIDER_RESPONSE_INVALID');
  }
  let text: string;
  try {
    text = await response.text();
  } catch {
    throw new ExternalIdentityProviderError('PROVIDER_REQUEST_FAILED');
  }
  if (text.length > maxBytes) {
    throw new ExternalIdentityProviderError('PROVIDER_RESPONSE_INVALID');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ExternalIdentityProviderError('PROVIDER_RESPONSE_INVALID');
  }
}

/** JWKS(`{keys: [...]}`)からkidが一致するJWKを1件だけ返す。見つからなければ拒否する。 */
export async function resolveProviderVerificationKey(
  provider: ExternalIdentityProvider,
  idToken: string,
  options: ProviderNetworkOptions = {},
): Promise<JsonWebKey> {
  const config = oidcProviderConfig(provider);
  const kid = unverifiedJwtKid(idToken);
  const deadlineFetch = boundedDeadlineFetch(options);

  let response: Response;
  try {
    response = await deadlineFetch(config.jwksUri, { method: 'GET' });
  } catch {
    throw new ExternalIdentityProviderError('PROVIDER_REQUEST_FAILED');
  }
  if (!response.ok) throw new ExternalIdentityProviderError('PROVIDER_REQUEST_FAILED');

  const body = await readBoundedJson(response, MAX_JWKS_RESPONSE_BYTES);
  if (!body || typeof body !== 'object' || !Array.isArray((body as Record<string, unknown>).keys)) {
    throw new ExternalIdentityProviderError('PROVIDER_RESPONSE_INVALID');
  }
  const keys = (body as Record<string, unknown>).keys as unknown[];
  const match = keys.find(
    (key) =>
      key &&
      typeof key === 'object' &&
      !Array.isArray(key) &&
      (key as Record<string, unknown>).kid === kid,
  );
  if (!match) throw new ExternalIdentityProviderError('PROVIDER_JWKS_KEY_NOT_FOUND');
  return match as JsonWebKey;
}

export interface TokenExchangeParams {
  provider: ExternalIdentityProvider;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  code: string;
  codeVerifier: string;
}

/** Authorization Code + PKCEをtoken endpointへ交換し、id_tokenだけを取り出す。 */
export async function exchangeAuthorizationCode(
  params: TokenExchangeParams,
  options: ProviderNetworkOptions = {},
): Promise<{ idToken: string }> {
  const config = oidcProviderConfig(params.provider);
  requireNonEmpty(params.clientId, 512);
  requireNonEmpty(params.clientSecret, 512);
  requireHttpsRedirect(params.redirectUri);
  requireNonEmpty(params.code, 2048);
  requireToken(params.codeVerifier);

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: params.redirectUri,
    client_id: params.clientId,
    client_secret: params.clientSecret,
    code_verifier: params.codeVerifier,
  });
  const deadlineFetch = boundedDeadlineFetch(options);

  let response: Response;
  try {
    response = await deadlineFetch(config.tokenEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
    });
  } catch {
    throw new ExternalIdentityProviderError('PROVIDER_REQUEST_FAILED');
  }
  if (!response.ok) throw new ExternalIdentityProviderError('PROVIDER_TOKEN_EXCHANGE_REJECTED');

  const json = await readBoundedJson(response, MAX_TOKEN_RESPONSE_BYTES);
  const idToken =
    json && typeof json === 'object' && !Array.isArray(json)
      ? (json as Record<string, unknown>).id_token
      : undefined;
  if (typeof idToken !== 'string' || idToken.length === 0 || idToken.length > 16_384) {
    throw new ExternalIdentityProviderError('PROVIDER_RESPONSE_INVALID');
  }
  return { idToken };
}
