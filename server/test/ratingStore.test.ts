import { describe, expect, it, vi } from 'vitest';
import { GLICKO2_INITIAL_RATING } from '../src/rating/glicko2';
import { RatingStoreError, SupabaseRatingStore, type RecordMatchRatingResultInput } from '../src/rating/ratingStore';
import type { SessionStoreCredential } from '../src/auth/supabaseSessionStore';

const ACCOUNT_A = '22222222-3333-4444-8555-666666666666';
const ACCOUNT_B = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
const SECRET = 'sb_secret_server-only-sentinel';
const credential: SessionStoreCredential = {
  environment: 'local',
  supabaseUrl: 'http://127.0.0.1:54321',
  secretKey: SECRET,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function recordInput(overrides: Partial<RecordMatchRatingResultInput> = {}): RecordMatchRatingResultInput {
  return {
    matchId: 'pvp-match-1',
    formatId: 'FREE_V1',
    accountIdA: ACCOUNT_A,
    expectedA: { ...GLICKO2_INITIAL_RATING, gamesPlayed: 0 },
    scoreA: 1,
    afterA: { rating: 1516, ratingDeviation: 290, volatility: 0.06 },
    accountIdB: ACCOUNT_B,
    expectedB: { ...GLICKO2_INITIAL_RATING, gamesPlayed: 0 },
    scoreB: 0,
    afterB: { rating: 1484, ratingDeviation: 290, volatility: 0.06 },
    ...overrides,
  };
}

describe('OLG-404 SupabaseRatingStore', () => {
  it('getRatingは行が無ければGlicko-2初期値とgamesPlayed:0を返す', async () => {
    const fetchMock = vi.fn(async () => json([]));
    const store = new SupabaseRatingStore(credential, { fetch: fetchMock });

    await expect(store.getRating(ACCOUNT_A, 'FREE_V1')).resolves.toEqual({
      ...GLICKO2_INITIAL_RATING,
      gamesPlayed: 0,
    });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      `http://127.0.0.1:54321/rest/v1/rating?account_id=eq.${ACCOUNT_A}&format_id=eq.FREE_V1&select=rating%2Crating_deviation%2Cvolatility%2Cgames_played&limit=1`,
    );
    expect(init.method).toBe('GET');
    expect(new Headers(init.headers).get('apikey')).toBe(SECRET);
  });

  it('getRatingは既存行を型変換して返す', async () => {
    const fetchMock = vi.fn(async () =>
      json([{ rating: 1620.5, rating_deviation: 80.25, volatility: 0.0591, games_played: 12 }]),
    );
    const store = new SupabaseRatingStore(credential, { fetch: fetchMock });

    await expect(store.getRating(ACCOUNT_A, 'FREE_V1')).resolves.toEqual({
      rating: 1620.5,
      ratingDeviation: 80.25,
      volatility: 0.0591,
      gamesPlayed: 12,
    });
  });

  it('recordMatchResultはsecret keyでRPCを叩きrecorded/replay/state_mismatchを型で返す', async () => {
    const fetchMock = vi.fn(async () =>
      json({
        state: 'recorded',
        rating_a: { rating: 1516, rating_deviation: 290, volatility: 0.06, games_played: 1 },
        rating_b: { rating: 1484, rating_deviation: 290, volatility: 0.06, games_played: 1 },
      }),
    );
    const store = new SupabaseRatingStore(credential, { fetch: fetchMock });

    await expect(store.recordMatchResult(recordInput())).resolves.toEqual({
      outcome: 'recorded',
      ratingA: { rating: 1516, ratingDeviation: 290, volatility: 0.06, gamesPlayed: 1 },
      ratingB: { rating: 1484, ratingDeviation: 290, volatility: 0.06, gamesPlayed: 1 },
    });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:54321/rest/v1/rpc/record_match_rating_result');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('apikey')).toBe(SECRET);
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({
      p_match_id: 'pvp-match-1',
      p_format_id: 'FREE_V1',
      p_account_id_a: ACCOUNT_A,
      p_score_a: 1,
      p_account_id_b: ACCOUNT_B,
      p_score_b: 0,
    });
  });

  it('recordMatchResultはstate_mismatchの現在値もそのまま返す', async () => {
    const fetchMock = vi.fn(async () =>
      json({
        state: 'state_mismatch',
        rating_a: { rating: 1530, rating_deviation: 260, volatility: 0.06, games_played: 2 },
        rating_b: { rating: 1484, rating_deviation: 290, volatility: 0.06, games_played: 1 },
      }),
    );
    const store = new SupabaseRatingStore(credential, { fetch: fetchMock });

    const result = await store.recordMatchResult(recordInput());
    expect(result.outcome).toBe('state_mismatch');
    expect(result.ratingA.gamesPlayed).toBe(2);
  });

  it('未知のstateはRatingStoreErrorを投げる', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'unknown' }));
    const store = new SupabaseRatingStore(credential, { fetch: fetchMock });

    await expect(store.recordMatchResult(recordInput())).rejects.toThrow(RatingStoreError);
  });

  it('accountIdA===accountIdBのような不正なUUIDはRPC送信前にCONFIG_INVALIDで止める', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'recorded' }));
    const store = new SupabaseRatingStore(credential, { fetch: fetchMock });

    await expect(
      store.recordMatchResult(recordInput({ accountIdA: 'not-a-uuid' })),
    ).rejects.toThrow(RatingStoreError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('HTTPエラー応答はRATING_STORE_UNAVAILABLEになる', async () => {
    const fetchMock = vi.fn(async () => json({ error: 'boom' }, 500));
    const store = new SupabaseRatingStore(credential, { fetch: fetchMock });

    await expect(store.getRating(ACCOUNT_A, 'FREE_V1')).rejects.toThrow(RatingStoreError);
  });
});
