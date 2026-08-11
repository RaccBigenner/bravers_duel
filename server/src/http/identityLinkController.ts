/**
 * OLG-112: LINE/Google linkingのcontroller配線。
 * 設計8.3/8.4のとおり、内部IDはaccount_idのまま変えず、外部IDは(issuer, subject)だけで一意にする。
 * OIDC/PKCE純粋層（externalIdentityLinking.ts）・provider network層（externalIdentityProvider.ts）・
 * RPC store（externalIdentityLinkStore.ts）を組み合わせるだけで、検証・DB永続化ロジック自体はここに置かない。
 *
 * POST /auth/link/{provider}/start: 既存の認証済みsessionから、PKCE code_verifier/state/nonceを
 *   作りbeginLinkAttemptで予約、authorize URLをJSONで返す。既存のvalidateUnsafeAuthRequest
 *   （POST・exact Origin・custom header必須）をそのまま使う。このpathは自front-endからのfetch専用の
 *   内部APIなので自由に置ける。
 * GET /auth/callback/{provider}: Google/LINE developer consoleへ登録済みのredirect URIそのもの
 *   （questions.json 2026-08-11T14:31登録・同日14:40「今すぐ登録する」で承諾済み。ここを変えると
 *   Google/LINE側の登録し直しが必要になるため、design docの旧案`/auth/link/{provider}/callback`
 *   より外部commitmentを優先する）。Google/LINEドメインからのtop-level navigationで届くため、
 *   validateAuthCallbackRequest（origin/method/URLの形だけを見る専用検証）を使う。CSRF対策は
 *   OAuth標準どおりstateパラメータの照合（claimLinkAttemptのdigest突合・単一使用・10分TTL）に委ねる。
 *   claimLinkAttempt→exchangeAuthorizationCode→resolveProviderVerificationKey→verifyOidcIdToken→
 *   finalizeLinkの順に処理し、成功/失敗いずれもbrowserをapp originへ302 redirectして終える
 *   （token等の機微値をURLへ絶対に載せない。結果はquery flagだけ）。
 *
 * Google/LINEの実OAuth client（client_id/secret）は実資源作成のため社長の決裁待ち（質問箱2026-08-11登録・
 * 同日「今すぐ登録する」で承諾済みだが値は未着手）。ここのcontroller自体はunit testで決裁を待たず検証できる。
 * 設定が無い環境ではPROVIDER_LINK_UNAVAILABLEを返しfail closedにするだけで、既存の他routeには影響しない。
 *
 * 設計8.4の「直近再認証必須」は、匿名accountにはpassword等の別認証手段がなく、opaque session tokenは
 * 毎requestでDB照合される（stateless JWTを使わない既存方針）ため、有効なsession principalの存在をもって
 * 満たすものとする。将来、外部link済みaccountのre-link等でstep-up認証が要る段階になったらここを拡張する。
 */
import {
  clearOpaqueCookie,
  parseOpaqueCookie,
  resolveCookieProfile,
  type CookieProfile,
} from '../auth/sessionCookies';
import {
  tokenDigestCandidates,
  tokenDigestHex,
  type SessionCryptoKeys,
} from '../auth/sessionCrypto';
import { lookupOpaqueSessionToken } from '../auth/sessionAuthentication';
import {
  createSessionRuntimeConfig,
  SessionRuntimeConfigError,
  type SessionRuntimeBindings,
  type SessionRuntimeConfig,
} from '../auth/sessionRuntimeConfig';
import {
  SupabaseSessionStore,
  type SessionPrincipal,
  type SessionStore,
  type SessionStoreCredential,
} from '../auth/supabaseSessionStore';
import {
  ExternalIdentityLinkError,
  generateLinkAttemptToken,
  generatePkceCodeVerifier,
  pkceCodeChallengeS256,
  verifyOidcIdToken,
  type ExternalIdentityProvider,
  type VerifiedExternalIdentity,
} from '../auth/externalIdentityLinking';
import {
  ExternalIdentityProviderError,
  buildAuthorizationUrl,
  exchangeAuthorizationCode,
  oidcProviderConfig,
  resolveProviderVerificationKey,
  type AuthorizationUrlParams,
  type ProviderNetworkOptions,
  type TokenExchangeParams,
} from '../auth/externalIdentityProvider';
import {
  ExternalIdentityLinkStoreError,
  SupabaseExternalIdentityLinkStore,
  type ExternalIdentityLinkStore,
} from '../auth/externalIdentityLinkStore';
import {
  AuthRequestError,
  hasOnlyObjectKeys,
  readAuthJsonObject,
  validateAuthCallbackRequest,
  validateUnsafeAuthRequest,
} from './authRequest';

/**
 * startは内部専用（自front-endからのfetchのみ）なので`/auth/link/{provider}/start`のまま自由に置ける。
 * callbackはGoogle/LINE developer consoleへ登録済みのredirect URIそのものなので、
 * 社長へ依頼・承諾済みの`https://<host>/auth/callback/{provider}`（questions.json 2026-08-11T14:31登録・
 * 同日14:40「今すぐ登録する」で承諾済み）と完全一致させる。ここを変えるとGoogle/LINE側の
 * 登録し直しが必要になるため、design docの旧案(`/auth/link/{provider}/callback`)より
 * この外部commitmentを優先する。
 */
const START_PATTERN = /^\/auth\/link\/(google|line)\/start$/;
const CALLBACK_PATTERN = /^\/auth\/callback\/(google|line)$/;
const LINK_UPSTREAM_TIMEOUT_MS = 7_000;

export interface IdentityLinkAccessBindings extends SessionRuntimeBindings {
  GOOGLE_LINK_CLIENT_ID?: unknown;
  GOOGLE_LINK_CLIENT_SECRET?: unknown;
  LINE_LINK_CLIENT_ID?: unknown;
  LINE_LINK_CLIENT_SECRET?: unknown;
}

export interface ProviderClientCredential {
  clientId: string;
  clientSecret: string;
}

export interface IdentityLinkAccessDependencies {
  createSessionStore(credential: SessionStoreCredential, signal: AbortSignal): SessionStore;
  createLinkStore(credential: SessionStoreCredential, signal: AbortSignal): ExternalIdentityLinkStore;
  generatePkceCodeVerifier(): string;
  generateLinkAttemptToken(): string;
  pkceCodeChallengeS256(codeVerifier: string): Promise<string>;
  buildAuthorizationUrl(params: AuthorizationUrlParams): string;
  exchangeAuthorizationCode(
    params: TokenExchangeParams,
    options: ProviderNetworkOptions,
  ): Promise<{ idToken: string }>;
  resolveProviderVerificationKey(
    provider: ExternalIdentityProvider,
    idToken: string,
    options: ProviderNetworkOptions,
  ): Promise<JsonWebKey>;
  verifyOidcIdToken(params: {
    idToken: string;
    expectedIssuer: string;
    expectedAudience: string;
    expectedNonce: string;
    provider: ExternalIdentityProvider;
    publicKeyJwk: JsonWebKey;
    nowEpochSeconds: number;
  }): Promise<VerifiedExternalIdentity>;
  now(): Date;
}

const DEFAULT_DEPENDENCIES = Object.freeze({
  createSessionStore: (credential, signal) =>
    new SupabaseSessionStore(credential, { signal, timeoutMs: LINK_UPSTREAM_TIMEOUT_MS }),
  createLinkStore: (credential, signal) =>
    new SupabaseExternalIdentityLinkStore(credential, { signal, timeoutMs: LINK_UPSTREAM_TIMEOUT_MS }),
  generatePkceCodeVerifier,
  generateLinkAttemptToken,
  pkceCodeChallengeS256,
  buildAuthorizationUrl,
  exchangeAuthorizationCode,
  resolveProviderVerificationKey,
  verifyOidcIdToken,
  now: () => new Date(),
} satisfies IdentityLinkAccessDependencies);

function responseHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Pragma', 'no-cache');
  headers.set('X-Content-Type-Options', 'nosniff');
  return headers;
}

function linkJson(body: unknown, status: number, init?: HeadersInit): Response {
  const headers = responseHeaders(init);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), { status, headers });
}

function sessionRequired(profile: CookieProfile, clear: boolean): Response {
  const headers = responseHeaders();
  if (clear) headers.append('Set-Cookie', clearOpaqueCookie('session', profile));
  return linkJson({ error: 'SESSION_REQUIRED' }, 401, headers);
}

function integrityFailure(): Response {
  return linkJson({ error: 'SESSION_INTEGRITY_FAILURE' }, 503);
}

function unavailable(): Response {
  return linkJson({ error: 'IDENTITY_LINK_UNAVAILABLE' }, 503);
}

function providerLinkUnavailable(): Response {
  return linkJson({ error: 'PROVIDER_LINK_UNAVAILABLE' }, 503);
}

/** 結果はtoken等を一切載せないquery flagだけ。web UIの連携済み表示はこれを読んで作る（別途未着手）。 */
function callbackRedirect(appOrigin: string, params: Record<string, string>): Response {
  const target = new URL(appOrigin);
  for (const [key, value] of Object.entries(params)) target.searchParams.set(key, value);
  const headers = responseHeaders({ Location: target.toString() });
  return new Response(null, { status: 302, headers });
}

function callbackError(appOrigin: string, provider: ExternalIdentityProvider, code: string): Response {
  return callbackRedirect(appOrigin, { identityLink: 'error', provider, code });
}

function callbackSuccess(appOrigin: string, provider: ExternalIdentityProvider): Response {
  return callbackRedirect(appOrigin, { identityLink: 'success', provider });
}

async function resolvePrincipal(
  request: Request,
  config: SessionRuntimeConfig,
  profile: CookieProfile,
  dependencies: IdentityLinkAccessDependencies,
): Promise<{ principal: SessionPrincipal } | { response: Response }> {
  const cookie = parseOpaqueCookie(request.headers.get('Cookie'), 'session', profile);
  if (cookie.state !== 'valid') {
    return { response: sessionRequired(profile, cookie.state === 'invalid') };
  }
  const store = dependencies.createSessionStore(config.storeCredential, request.signal);
  const lookup = await lookupOpaqueSessionToken(cookie.token, store, config.cryptoKeys);
  if (lookup.state === 'ready') return { principal: lookup.principal };
  if (lookup.state === 'ambiguous' || lookup.state === 'integrity_failure') {
    return { response: integrityFailure() };
  }
  return { response: sessionRequired(profile, true) };
}

function providerClientCredential(
  bindings: IdentityLinkAccessBindings,
  provider: ExternalIdentityProvider,
): ProviderClientCredential | null {
  const clientId = provider === 'google' ? bindings.GOOGLE_LINK_CLIENT_ID : bindings.LINE_LINK_CLIENT_ID;
  const clientSecret =
    provider === 'google' ? bindings.GOOGLE_LINK_CLIENT_SECRET : bindings.LINE_LINK_CLIENT_SECRET;
  if (
    typeof clientId !== 'string' ||
    clientId.length === 0 ||
    typeof clientSecret !== 'string' ||
    clientSecret.length === 0
  ) {
    return null;
  }
  return { clientId, clientSecret };
}

function redirectUriFor(appOrigin: string, provider: ExternalIdentityProvider): string {
  return `${appOrigin}/auth/callback/${provider}`;
}

async function handleStart(
  request: Request,
  provider: ExternalIdentityProvider,
  config: SessionRuntimeConfig,
  profile: CookieProfile,
  bindings: IdentityLinkAccessBindings,
  dependencies: IdentityLinkAccessDependencies,
): Promise<Response> {
  const credential = providerClientCredential(bindings, provider);
  if (!credential) return providerLinkUnavailable();

  const resolution = await resolvePrincipal(request, config, profile, dependencies);
  if ('response' in resolution) return resolution.response;
  const principal = resolution.principal;

  const codeVerifier = dependencies.generatePkceCodeVerifier();
  const codeChallenge = await dependencies.pkceCodeChallengeS256(codeVerifier);
  const nonce = dependencies.generateLinkAttemptToken();
  const stateToken = dependencies.generateLinkAttemptToken();
  const stateDigestHex = await tokenDigestHex(
    stateToken,
    'link_state',
    config.cryptoKeys.activeHmac,
  );

  const linkStore = dependencies.createLinkStore(config.storeCredential, request.signal);
  try {
    await linkStore.beginLinkAttempt({
      accountId: principal.accountId,
      provider,
      stateDigestHex,
      digestKeyVersion: config.cryptoKeys.activeHmac.keyVersion,
      nonce,
      codeVerifier,
    });
  } catch (error) {
    if (error instanceof ExternalIdentityLinkStoreError && error.code === 'PROVIDER_ALREADY_LINKED') {
      return linkJson({ error: error.code }, 409);
    }
    return unavailable();
  }

  const redirectUrl = dependencies.buildAuthorizationUrl({
    provider,
    clientId: credential.clientId,
    redirectUri: redirectUriFor(config.appOrigin, provider),
    state: stateToken,
    nonce,
    codeChallenge,
  });
  return linkJson({ redirectUrl }, 200);
}

async function claimLinkAttemptByCandidates(
  linkStore: ExternalIdentityLinkStore,
  stateToken: string,
  cryptoKeys: SessionCryptoKeys,
): Promise<
  | { state: 'claimed'; attemptId: string; accountId: string; provider: ExternalIdentityProvider; nonce: string; codeVerifier: string }
  | { state: 'not_found' }
> {
  const candidates = await tokenDigestCandidates(stateToken, 'link_state', cryptoKeys);
  for (const candidate of candidates) {
    try {
      const claimed = await linkStore.claimLinkAttempt(candidate.digestHex);
      return { state: 'claimed', ...claimed };
    } catch (error) {
      if (error instanceof ExternalIdentityLinkStoreError && error.code === 'LINK_ATTEMPT_NOT_FOUND') {
        continue;
      }
      throw error;
    }
  }
  return { state: 'not_found' };
}

async function handleCallback(
  request: Request,
  target: URL,
  provider: ExternalIdentityProvider,
  config: SessionRuntimeConfig,
  bindings: IdentityLinkAccessBindings,
  dependencies: IdentityLinkAccessDependencies,
): Promise<Response> {
  const appOrigin = config.appOrigin;
  if (target.searchParams.get('error')) {
    return callbackError(appOrigin, provider, 'PROVIDER_DENIED');
  }
  const code = target.searchParams.get('code');
  const state = target.searchParams.get('state');
  if (
    typeof code !== 'string' ||
    code.length === 0 ||
    code.length > 2048 ||
    typeof state !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(state)
  ) {
    return callbackError(appOrigin, provider, 'AUTH_CALLBACK_INVALID');
  }

  const credential = providerClientCredential(bindings, provider);
  if (!credential) return callbackError(appOrigin, provider, 'PROVIDER_LINK_UNAVAILABLE');

  const linkStore = dependencies.createLinkStore(config.storeCredential, request.signal);
  let claimed: Awaited<ReturnType<typeof claimLinkAttemptByCandidates>>;
  try {
    claimed = await claimLinkAttemptByCandidates(linkStore, state, config.cryptoKeys);
  } catch {
    return callbackError(appOrigin, provider, 'IDENTITY_LINK_UNAVAILABLE');
  }
  if (claimed.state !== 'claimed' || claimed.provider !== provider) {
    return callbackError(appOrigin, provider, 'LINK_ATTEMPT_NOT_FOUND');
  }

  let verified: VerifiedExternalIdentity;
  try {
    const networkOptions: ProviderNetworkOptions = { signal: request.signal, timeoutMs: LINK_UPSTREAM_TIMEOUT_MS };
    const { idToken } = await dependencies.exchangeAuthorizationCode(
      {
        provider,
        clientId: credential.clientId,
        clientSecret: credential.clientSecret,
        redirectUri: redirectUriFor(appOrigin, provider),
        code,
        codeVerifier: claimed.codeVerifier,
      },
      networkOptions,
    );
    const publicKeyJwk = await dependencies.resolveProviderVerificationKey(provider, idToken, networkOptions);
    verified = await dependencies.verifyOidcIdToken({
      idToken,
      expectedIssuer: oidcProviderConfig(provider).issuer,
      expectedAudience: credential.clientId,
      expectedNonce: claimed.nonce,
      provider,
      publicKeyJwk,
      nowEpochSeconds: Math.floor(dependencies.now().getTime() / 1000),
    });
  } catch (error) {
    if (error instanceof ExternalIdentityProviderError) {
      return callbackError(appOrigin, provider, error.code);
    }
    if (error instanceof ExternalIdentityLinkError) {
      return callbackError(appOrigin, provider, error.code);
    }
    return callbackError(appOrigin, provider, 'IDENTITY_LINK_UNAVAILABLE');
  }

  try {
    await linkStore.finalizeLink({
      attemptId: claimed.attemptId,
      issuer: verified.issuer,
      subject: verified.subject,
      email: verified.email,
      emailVerified: verified.emailVerified,
    });
  } catch (error) {
    if (error instanceof ExternalIdentityLinkStoreError) {
      return callbackError(appOrigin, provider, error.code);
    }
    return callbackError(appOrigin, provider, 'IDENTITY_LINK_UNAVAILABLE');
  }

  return callbackSuccess(appOrigin, provider);
}

export function createIdentityLinkRequestHandler(
  dependencies: IdentityLinkAccessDependencies = DEFAULT_DEPENDENCIES,
): (request: Request, bindings: IdentityLinkAccessBindings) => Promise<Response | null> {
  return async (request, bindings) => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return null;
    }
    const startMatch = START_PATTERN.exec(url.pathname);
    const callbackMatch = startMatch ? null : CALLBACK_PATTERN.exec(url.pathname);
    if (!startMatch && !callbackMatch) return null;
    const provider = (startMatch ?? callbackMatch)![1] as ExternalIdentityProvider;
    const action: 'start' | 'callback' = startMatch ? 'start' : 'callback';
    const expectedMethod = action === 'start' ? 'POST' : 'GET';
    if (request.method !== expectedMethod) {
      return linkJson({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: expectedMethod });
    }

    try {
      const config = createSessionRuntimeConfig(bindings);
      if (action === 'callback') {
        const target = validateAuthCallbackRequest(request, config.appOrigin);
        return await handleCallback(request, target, provider, config, bindings, dependencies);
      }

      validateUnsafeAuthRequest(request, config.appOrigin);
      const body = await readAuthJsonObject(request);
      if (!hasOnlyObjectKeys(body, [])) {
        throw new AuthRequestError('AUTH_BODY_INVALID', 400);
      }
      const profile = resolveCookieProfile(config.appEnvironment, request.url);
      return await handleStart(request, provider, config, profile, bindings, dependencies);
    } catch (error) {
      if (error instanceof AuthRequestError) {
        return linkJson({ error: error.code }, error.status);
      }
      if (error instanceof SessionRuntimeConfigError) return unavailable();
      return unavailable();
    }
  };
}

export const handleIdentityLinkRequest = createIdentityLinkRequestHandler();
