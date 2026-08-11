/**
 * OLG-112: server/migrations/20260808150000_external_identity_linking.sqlのRPC3種
 * (begin/claim/finalize_identity_link)を叩く薄いHTTP層。supabaseSessionStore.tsの
 * #rpc規約（apikey/Authorization=secretKey、p_プレフィクスのbody、応答長上限）をそのまま踏襲する。
 * DB migration/RPC定義とTS純粋層（externalIdentityLinking.ts）の橋渡しのみを担い、
 * OIDC検証・PKCE生成はここでは行わない。controller配線は別module（後続child task）が担う。
 */
import type { ExternalIdentityProvider } from './externalIdentityLinking';
import { createDeadlineFetch } from '../http/deadlineFetch';
import { isExactLocalHostname, isLoopbackHostname } from '../http/urlHostPolicy';
import type { SessionStoreCredential } from './supabaseSessionStore';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MAX_RPC_RESPONSE_LENGTH = 32_768;

export type ExternalIdentityLinkStoreErrorCode =
  | 'IDENTITY_LINK_STORE_CONFIG_INVALID'
  | 'IDENTITY_LINK_STORE_UNAVAILABLE'
  | 'IDENTITY_LINK_STORE_RESPONSE_INVALID'
  | 'PROVIDER_ALREADY_LINKED'
  | 'INVALID_LINK_ATTEMPT_INPUT'
  | 'LINK_ATTEMPT_NOT_FOUND'
  | 'IDENTITY_ALREADY_LINKED_ELSEWHERE';

export class ExternalIdentityLinkStoreError extends Error {
  constructor(public readonly code: ExternalIdentityLinkStoreErrorCode) {
    super(code);
    this.name = 'ExternalIdentityLinkStoreError';
  }
}

export interface BeginLinkAttemptInput {
  accountId: string;
  provider: ExternalIdentityProvider;
  stateDigestHex: string;
  digestKeyVersion: number;
  nonce: string;
  codeVerifier: string;
}

export interface ClaimedLinkAttempt {
  attemptId: string;
  accountId: string;
  provider: ExternalIdentityProvider;
  nonce: string;
  codeVerifier: string;
}

export interface FinalizeLinkInput {
  attemptId: string;
  issuer: string;
  subject: string;
  email: string | null;
  emailVerified: boolean;
}

export interface FinalizedLink {
  identityId: string;
  accountId: string;
  provider: ExternalIdentityProvider;
  cooldownUntil: string;
}

export interface ExternalIdentityLinkStore {
  beginLinkAttempt(input: BeginLinkAttemptInput): Promise<{ attemptId: string }>;
  claimLinkAttempt(stateDigestHex: string): Promise<ClaimedLinkAttempt>;
  finalizeLink(input: FinalizeLinkInput): Promise<FinalizedLink>;
}

interface StoreDependencies {
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function normalizedUrl(credential: SessionStoreCredential): string {
  if (typeof credential?.supabaseUrl !== 'string') {
    throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_CONFIG_INVALID');
  }
  let url: URL;
  try {
    url = new URL(credential.supabaseUrl);
  } catch {
    throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_CONFIG_INVALID');
  }
  if (
    (credential.environment !== 'local' && credential.environment !== 'remote') ||
    (credential.environment === 'local' &&
      (url.protocol !== 'http:' || !isExactLocalHostname(url.hostname))) ||
    (credential.environment === 'remote' &&
      (url.protocol !== 'https:' || isLoopbackHostname(url.hostname))) ||
    url.username ||
    url.password ||
    (url.pathname !== '' && url.pathname !== '/') ||
    url.search ||
    url.hash ||
    typeof credential.secretKey !== 'string' ||
    !credential.secretKey.startsWith('sb_secret_') ||
    credential.secretKey !== credential.secretKey.trim()
  ) {
    throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_CONFIG_INVALID');
  }
  return url.toString().replace(/\/$/u, '');
}

function provider(value: string): ExternalIdentityProvider {
  if (value !== 'google' && value !== 'line') {
    throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_CONFIG_INVALID');
  }
  return value;
}

function accountId(value: string): string {
  if (!UUID_PATTERN.test(value)) {
    throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_CONFIG_INVALID');
  }
  return value;
}

function digestHex(value: string): string {
  if (!DIGEST_PATTERN.test(value)) {
    throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_CONFIG_INVALID');
  }
  return value;
}

function opaqueToken(value: string): string {
  if (!TOKEN_PATTERN.test(value)) {
    throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_CONFIG_INVALID');
  }
  return value;
}

function keyVersion(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 32_767) {
    throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_CONFIG_INVALID');
  }
  return value;
}

function boundedString(value: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > maxLength) {
    throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_CONFIG_INVALID');
  }
  return value;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_RESPONSE_INVALID');
  }
  return value as Record<string, unknown>;
}

function responseUuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_RESPONSE_INVALID');
  }
  return value;
}

function responseString(value: unknown, pattern?: RegExp): string {
  if (typeof value !== 'string' || value.length === 0 || (pattern && !pattern.test(value))) {
    throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_RESPONSE_INVALID');
  }
  return value;
}

function responseProvider(value: unknown): ExternalIdentityProvider {
  if (value !== 'google' && value !== 'line') {
    throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_RESPONSE_INVALID');
  }
  return value;
}

function isoTimestamp(value: unknown): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_RESPONSE_INVALID');
  }
  return value;
}

/** SQLのraise exception messageは常にPostgRESTのmessageフィールドへそのまま出る。 */
const RPC_ERROR_CODES: ReadonlySet<ExternalIdentityLinkStoreErrorCode> = new Set([
  'PROVIDER_ALREADY_LINKED',
  'INVALID_LINK_ATTEMPT_INPUT',
  'LINK_ATTEMPT_NOT_FOUND',
  'IDENTITY_ALREADY_LINKED_ELSEWHERE',
]);

function rpcErrorFromMessage(message: unknown): ExternalIdentityLinkStoreError {
  if (typeof message === 'string' && RPC_ERROR_CODES.has(message as ExternalIdentityLinkStoreErrorCode)) {
    return new ExternalIdentityLinkStoreError(message as ExternalIdentityLinkStoreErrorCode);
  }
  return new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_UNAVAILABLE');
}

export class SupabaseExternalIdentityLinkStore implements ExternalIdentityLinkStore {
  readonly #baseUrl: string;
  readonly #secretKey: string;
  readonly #fetch: typeof fetch;

  constructor(credential: SessionStoreCredential, dependencies: StoreDependencies = {}) {
    this.#baseUrl = normalizedUrl(credential);
    this.#secretKey = credential.secretKey;
    try {
      this.#fetch = createDeadlineFetch(dependencies.fetch ?? fetch, {
        timeoutMs: dependencies.timeoutMs ?? 10_000,
        signal: dependencies.signal,
      });
    } catch {
      throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_CONFIG_INVALID');
    }
  }

  async #rpc(name: string, body: Record<string, unknown>): Promise<unknown> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          apikey: this.#secretKey,
          Authorization: `Bearer ${this.#secretKey}`,
        },
        body: JSON.stringify(body),
      });
    } catch {
      throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_UNAVAILABLE');
    }

    const declaredLength = Number(response.headers.get('Content-Length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RPC_RESPONSE_LENGTH) {
      throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_RESPONSE_INVALID');
    }
    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_UNAVAILABLE');
    }
    if (text.length > MAX_RPC_RESPONSE_LENGTH) {
      throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_RESPONSE_INVALID');
    }
    let parsed: unknown;
    try {
      parsed = text.length > 0 ? (JSON.parse(text) as unknown) : null;
    } catch {
      throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_RESPONSE_INVALID');
    }
    if (!response.ok) {
      const errorMessage =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>).message
          : undefined;
      throw rpcErrorFromMessage(errorMessage);
    }
    return parsed;
  }

  async beginLinkAttempt(input: BeginLinkAttemptInput): Promise<{ attemptId: string }> {
    const value = object(
      await this.#rpc('begin_identity_link_attempt', {
        p_account_id: accountId(input.accountId),
        p_provider: provider(input.provider),
        p_state_digest_hex: digestHex(input.stateDigestHex),
        p_digest_key_version: keyVersion(input.digestKeyVersion),
        p_nonce: opaqueToken(input.nonce),
        p_code_verifier: opaqueToken(input.codeVerifier),
      }),
    );
    if (value.state !== 'created') {
      throw new ExternalIdentityLinkStoreError('IDENTITY_LINK_STORE_RESPONSE_INVALID');
    }
    return { attemptId: responseUuid(value.attempt_id) };
  }

  async claimLinkAttempt(stateDigestHex: string): Promise<ClaimedLinkAttempt> {
    const value = object(
      await this.#rpc('claim_identity_link_attempt', {
        p_state_digest_hex: digestHex(stateDigestHex),
      }),
    );
    return {
      attemptId: responseUuid(value.attempt_id),
      accountId: responseUuid(value.account_id),
      provider: responseProvider(value.provider),
      nonce: responseString(value.nonce, TOKEN_PATTERN),
      codeVerifier: responseString(value.code_verifier, TOKEN_PATTERN),
    };
  }

  async finalizeLink(input: FinalizeLinkInput): Promise<FinalizedLink> {
    const value = object(
      await this.#rpc('finalize_identity_link', {
        p_attempt_id: accountId(input.attemptId),
        p_issuer: boundedString(input.issuer, 255),
        p_subject: boundedString(input.subject, 255),
        p_email: input.email === null ? null : boundedString(input.email, 320),
        p_email_verified: input.emailVerified === true,
      }),
    );
    return {
      identityId: responseUuid(value.identity_id),
      accountId: responseUuid(value.account_id),
      provider: responseProvider(value.provider),
      cooldownUntil: isoTimestamp(value.cooldown_until),
    };
  }
}
