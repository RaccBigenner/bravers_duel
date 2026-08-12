/**
 * OLG-112: `GET /auth/callback/{provider}`（server/src/http/identityLinkController.ts）が
 * 成功/失敗いずれもtoken等を載せずapp originへ302 redirectする時に付けるquery
 * （`identityLink=success|error`・`provider=google|line`・失敗時のみ`code=<ERROR_CODE>`）を、
 * 画面が使える連携状態へ変換する純粋層。query parameter名・値はcontroller側の
 * callbackSuccess/callbackErrorと一字一句揃える（ずれると成功しても失敗しても画面に何も出ない）。
 * 文言化（未設定・失敗時のエラー文言を全パターン表示）は別module（後続child task）が担う。
 */

export type ExternalIdentityProvider = 'google' | 'line';

const PROVIDERS: ReadonlySet<string> = new Set<ExternalIdentityProvider>(['google', 'line']);

function isExternalIdentityProvider(value: string | null): value is ExternalIdentityProvider {
  return value !== null && PROVIDERS.has(value);
}

/**
 * controllerが送り得るcode全部。一覧はserver/src/auth/
 * {externalIdentityLinking,externalIdentityProvider,externalIdentityLinkStore}.tsの
 * ErrorCode型とidentityLinkController.tsのcallbackError呼び出し元（PROVIDER_DENIED/
 * AUTH_CALLBACK_INVALID/PROVIDER_LINK_UNAVAILABLE/LINK_ATTEMPT_NOT_FOUND/
 * IDENTITY_LINK_UNAVAILABLE）に揃える。ここは表示用ラベルを持たない
 * （未知のcodeも`UNKNOWN`へ倒すだけで、文言マッピングは別タスク）ので、
 * server側にcodeが増減してもここは直さなくてよい。
 */
const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set([
  'PROVIDER_DENIED',
  'AUTH_CALLBACK_INVALID',
  'PROVIDER_LINK_UNAVAILABLE',
  'LINK_ATTEMPT_NOT_FOUND',
  'IDENTITY_LINK_UNAVAILABLE',
  // externalIdentityProvider.ts: ExternalIdentityProviderErrorCode
  'PROVIDER_CONFIG_INVALID',
  'PROVIDER_REQUEST_FAILED',
  'PROVIDER_RESPONSE_INVALID',
  'PROVIDER_JWKS_KEY_NOT_FOUND',
  'PROVIDER_TOKEN_EXCHANGE_REJECTED',
  // externalIdentityLinking.ts: ExternalIdentityLinkErrorCode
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
  // externalIdentityLinkStore.ts: ExternalIdentityLinkStoreErrorCode
  'IDENTITY_LINK_STORE_CONFIG_INVALID',
  'IDENTITY_LINK_STORE_UNAVAILABLE',
  'IDENTITY_LINK_STORE_RESPONSE_INVALID',
  'PROVIDER_ALREADY_LINKED',
  'INVALID_LINK_ATTEMPT_INPUT',
  'IDENTITY_ALREADY_LINKED_ELSEWHERE',
]);

export type IdentityLinkCallbackErrorCode =
  | 'PROVIDER_DENIED'
  | 'AUTH_CALLBACK_INVALID'
  | 'PROVIDER_LINK_UNAVAILABLE'
  | 'LINK_ATTEMPT_NOT_FOUND'
  | 'IDENTITY_LINK_UNAVAILABLE'
  | 'PROVIDER_CONFIG_INVALID'
  | 'PROVIDER_REQUEST_FAILED'
  | 'PROVIDER_RESPONSE_INVALID'
  | 'PROVIDER_JWKS_KEY_NOT_FOUND'
  | 'PROVIDER_TOKEN_EXCHANGE_REJECTED'
  | 'OIDC_CONFIG_INVALID'
  | 'OIDC_TOKEN_MALFORMED'
  | 'OIDC_ALG_UNSUPPORTED'
  | 'OIDC_SIGNATURE_INVALID'
  | 'OIDC_CLAIMS_INVALID'
  | 'OIDC_ISSUER_MISMATCH'
  | 'OIDC_AUDIENCE_MISMATCH'
  | 'OIDC_NONCE_MISMATCH'
  | 'OIDC_EXPIRED'
  | 'OIDC_NOT_YET_VALID'
  | 'IDENTITY_LINK_STORE_CONFIG_INVALID'
  | 'IDENTITY_LINK_STORE_UNAVAILABLE'
  | 'IDENTITY_LINK_STORE_RESPONSE_INVALID'
  | 'PROVIDER_ALREADY_LINKED'
  | 'INVALID_LINK_ATTEMPT_INPUT'
  | 'IDENTITY_ALREADY_LINKED_ELSEWHERE'
  /** query自体が壊れている・serverが把握していないcodeなど、想定外を一括して倒す先。 */
  | 'UNKNOWN';

/**
 * `identityLinkMessages.ts`が全パターンの文言を持っているかテストで走査するための一覧。
 * `KNOWN_ERROR_CODES`と`IdentityLinkCallbackErrorCode`型の内容を実行時にも参照できるようexportする
 * （型はコンパイル時にしか存在しないため、テストで「全部埋まっているか」を確認するには値が要る）。
 */
export const IDENTITY_LINK_CALLBACK_ERROR_CODES: readonly IdentityLinkCallbackErrorCode[] = [
  ...(KNOWN_ERROR_CODES as ReadonlySet<IdentityLinkCallbackErrorCode>),
  'UNKNOWN',
];

export type IdentityLinkCallbackStatus =
  /** callback由来のqueryが無い＝いつもの画面表示（linking操作をしていない）。 */
  | { readonly kind: 'none' }
  | { readonly kind: 'success'; readonly provider: ExternalIdentityProvider }
  | {
      readonly kind: 'error';
      readonly provider: ExternalIdentityProvider | null;
      readonly code: IdentityLinkCallbackErrorCode;
    };

/** callback redirectが付けるquery parameter名。consumeで再利用するためexportする。 */
export const IDENTITY_LINK_CALLBACK_PARAMS = Object.freeze(['identityLink', 'provider', 'code'] as const);

/**
 * `location.search`（`?`込みでも無しでも可）からlinking結果を読む。
 * fail closed: `identityLink`が`success`/`error`以外・providerが`google`/`line`以外の壊れた
 * queryは、何も起きていないのと区別が付かないため`none`に倒す（改竄されても誤表示しない）。
 * 失敗時のみ、providerが壊れていても`code`はそのまま活かす（原因表示を優先する）。
 */
export function parseIdentityLinkCallbackStatus(search: string): IdentityLinkCallbackStatus {
  const params = new URLSearchParams(search);
  const flag = params.get('identityLink');
  const providerRaw = params.get('provider');
  const provider = isExternalIdentityProvider(providerRaw) ? providerRaw : null;

  if (flag === 'success') {
    return provider !== null ? { kind: 'success', provider } : { kind: 'none' };
  }
  if (flag === 'error') {
    const codeRaw = params.get('code');
    const code: IdentityLinkCallbackErrorCode =
      codeRaw !== null && KNOWN_ERROR_CODES.has(codeRaw)
        ? (codeRaw as IdentityLinkCallbackErrorCode)
        : 'UNKNOWN';
    return { kind: 'error', provider, code };
  }
  return { kind: 'none' };
}

/**
 * callback結果は一度しか使わない（reloadやブラウザ「戻る」で同じ成功/失敗表示が復活しないよう、
 * 読んだら画面遷移側が`history.replaceState`等でURLから消す）。そのための消去後query文字列を作る。
 * 対象外のparameter（他機能のquery）はそのまま残す。
 */
export function stripIdentityLinkCallbackParams(search: string): string {
  const params = new URLSearchParams(search);
  for (const key of IDENTITY_LINK_CALLBACK_PARAMS) params.delete(key);
  const remaining = params.toString();
  return remaining.length > 0 ? `?${remaining}` : '';
}
