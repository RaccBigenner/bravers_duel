/**
 * OLG-404: rating/rating_historyのSupabase RPC/Data API薄いwrapper。
 * server/src/ledger（OLG-200想定の所持/BP台帳）と同じ形: service_role secret keyで
 * RPCを叩き、レスポンスは1件ずつ型検証してから返す。DB接続文字列は扱わずfetchだけを使う。
 */
import { createDeadlineFetch } from '../http/deadlineFetch';
import { assertSessionStoreCredential, type SessionStoreCredential } from '../auth/supabaseSessionStore';
import { GLICKO2_INITIAL_RATING, type Glicko2Rating } from './glicko2';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FORMAT_ID_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const MATCH_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_RPC_RESPONSE_LENGTH = 32_768;

export interface RatingSnapshot extends Glicko2Rating {
  gamesPlayed: number;
}

export type Glicko2MatchScore = 0 | 0.5 | 1;

export interface RecordMatchRatingResultInput {
  matchId: string;
  formatId: string;
  accountIdA: string;
  expectedA: RatingSnapshot;
  scoreA: Glicko2MatchScore;
  afterA: Glicko2Rating;
  accountIdB: string;
  expectedB: RatingSnapshot;
  scoreB: Glicko2MatchScore;
  afterB: Glicko2Rating;
}

export type RecordMatchRatingResult =
  | { outcome: 'recorded' | 'replay' | 'state_mismatch'; ratingA: RatingSnapshot; ratingB: RatingSnapshot };

export interface RatingStore {
  /** 行が無いaccount+formatはGLICKO2_INITIAL_RATING/gamesPlayed:0を返す（DBに書かない）。 */
  getRating(accountId: string, formatId: string): Promise<RatingSnapshot>;
  recordMatchResult(input: RecordMatchRatingResultInput): Promise<RecordMatchRatingResult>;
}

export type RatingStoreErrorCode =
  | 'RATING_STORE_CONFIG_INVALID'
  | 'RATING_STORE_UNAVAILABLE'
  | 'RATING_STORE_RESPONSE_INVALID';

export class RatingStoreError extends Error {
  constructor(public readonly code: RatingStoreErrorCode) {
    super(code);
    this.name = 'RatingStoreError';
  }
}

interface RatingStoreDependencies {
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function accountId(value: string): string {
  if (!UUID_PATTERN.test(value)) throw new RatingStoreError('RATING_STORE_CONFIG_INVALID');
  return value;
}

function formatId(value: string): string {
  if (!FORMAT_ID_PATTERN.test(value)) throw new RatingStoreError('RATING_STORE_CONFIG_INVALID');
  return value;
}

function matchId(value: string): string {
  if (!MATCH_ID_PATTERN.test(value)) throw new RatingStoreError('RATING_STORE_CONFIG_INVALID');
  return value;
}

function finiteRating(value: Glicko2Rating): Glicko2Rating {
  if (
    !Number.isFinite(value.rating) ||
    !Number.isFinite(value.ratingDeviation) ||
    value.ratingDeviation <= 0 ||
    !Number.isFinite(value.volatility) ||
    value.volatility <= 0
  ) {
    throw new RatingStoreError('RATING_STORE_CONFIG_INVALID');
  }
  return value;
}

function gamesPlayed(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RatingStoreError('RATING_STORE_CONFIG_INVALID');
  }
  return value;
}

function score(value: Glicko2MatchScore): Glicko2MatchScore {
  if (value !== 0 && value !== 0.5 && value !== 1) {
    throw new RatingStoreError('RATING_STORE_CONFIG_INVALID');
  }
  return value;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new RatingStoreError('RATING_STORE_RESPONSE_INVALID');
  }
  return value as Record<string, unknown>;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new RatingStoreError('RATING_STORE_RESPONSE_INVALID');
  return value;
}

function responseFiniteNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RatingStoreError('RATING_STORE_RESPONSE_INVALID');
  }
  return value;
}

function responseNonNegativeInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new RatingStoreError('RATING_STORE_RESPONSE_INVALID');
  }
  return Number(value);
}

function responseRatingSnapshot(value: unknown): RatingSnapshot {
  const row = object(value);
  return {
    rating: responseFiniteNumber(row.rating),
    ratingDeviation: responseFiniteNumber(row.rating_deviation),
    volatility: responseFiniteNumber(row.volatility),
    gamesPlayed: responseNonNegativeInteger(row.games_played),
  };
}

export class SupabaseRatingStore implements RatingStore {
  readonly #baseUrl: string;
  readonly #secretKey: string;
  readonly #fetch: typeof fetch;

  constructor(credential: SessionStoreCredential, dependencies: RatingStoreDependencies = {}) {
    try {
      assertSessionStoreCredential(credential);
    } catch {
      throw new RatingStoreError('RATING_STORE_CONFIG_INVALID');
    }
    this.#baseUrl = credential.supabaseUrl.replace(/\/$/u, '');
    this.#secretKey = credential.secretKey;
    try {
      this.#fetch = createDeadlineFetch(dependencies.fetch ?? fetch, {
        timeoutMs: dependencies.timeoutMs ?? 10_000,
        signal: dependencies.signal,
      });
    } catch {
      throw new RatingStoreError('RATING_STORE_CONFIG_INVALID');
    }
  }

  async #request(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<unknown> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method,
        headers: {
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          apikey: this.#secretKey,
          Authorization: `Bearer ${this.#secretKey}`,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new RatingStoreError('RATING_STORE_UNAVAILABLE');
    }

    const declaredLength = Number(response.headers.get('Content-Length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RPC_RESPONSE_LENGTH) {
      throw new RatingStoreError('RATING_STORE_RESPONSE_INVALID');
    }
    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new RatingStoreError('RATING_STORE_UNAVAILABLE');
    }
    if (!response.ok) throw new RatingStoreError('RATING_STORE_UNAVAILABLE');
    if (text.length > MAX_RPC_RESPONSE_LENGTH) {
      throw new RatingStoreError('RATING_STORE_RESPONSE_INVALID');
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new RatingStoreError('RATING_STORE_RESPONSE_INVALID');
    }
  }

  async getRating(rawAccountId: string, rawFormatId: string): Promise<RatingSnapshot> {
    const id = accountId(rawAccountId);
    const format = formatId(rawFormatId);
    const query = new URLSearchParams({
      account_id: `eq.${id}`,
      format_id: `eq.${format}`,
      select: 'rating,rating_deviation,volatility,games_played',
      limit: '1',
    });
    const rows = array(await this.#request('GET', `/rest/v1/rating?${query.toString()}`));
    if (rows.length === 0) {
      return { ...GLICKO2_INITIAL_RATING, gamesPlayed: 0 };
    }
    return responseRatingSnapshot(rows[0]);
  }

  async recordMatchResult(input: RecordMatchRatingResultInput): Promise<RecordMatchRatingResult> {
    const value = object(
      await this.#request('POST', '/rest/v1/rpc/record_match_rating_result', {
        p_match_id: matchId(input.matchId),
        p_format_id: formatId(input.formatId),
        p_account_id_a: accountId(input.accountIdA),
        p_expected_rating_a: finiteRating(input.expectedA).rating,
        p_expected_rating_deviation_a: input.expectedA.ratingDeviation,
        p_expected_volatility_a: input.expectedA.volatility,
        p_expected_games_played_a: gamesPlayed(input.expectedA.gamesPlayed),
        p_score_a: score(input.scoreA),
        p_rating_after_a: finiteRating(input.afterA).rating,
        p_rating_deviation_after_a: input.afterA.ratingDeviation,
        p_volatility_after_a: input.afterA.volatility,
        p_account_id_b: accountId(input.accountIdB),
        p_expected_rating_b: finiteRating(input.expectedB).rating,
        p_expected_rating_deviation_b: input.expectedB.ratingDeviation,
        p_expected_volatility_b: input.expectedB.volatility,
        p_expected_games_played_b: gamesPlayed(input.expectedB.gamesPlayed),
        p_score_b: score(input.scoreB),
        p_rating_after_b: finiteRating(input.afterB).rating,
        p_rating_deviation_after_b: input.afterB.ratingDeviation,
        p_volatility_after_b: input.afterB.volatility,
      }),
    );
    if (value.state !== 'recorded' && value.state !== 'replay' && value.state !== 'state_mismatch') {
      throw new RatingStoreError('RATING_STORE_RESPONSE_INVALID');
    }
    return {
      outcome: value.state,
      ratingA: responseRatingSnapshot(value.rating_a),
      ratingB: responseRatingSnapshot(value.rating_b),
    };
  }
}
