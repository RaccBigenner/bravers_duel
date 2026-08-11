/**
 * OLG-404: レート計算（Glicko-2）純粋関数。
 *
 * 仕様: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 4.2「レートマッチ」
 * - 初期値: rating 1500 / RD 350 / volatility 0.06
 * - 最初の10戦は暫定表示
 * - 1試合ごとに更新（rating periodは常に対戦相手1人だけを含む）
 * - 引き分けは0.5
 * - TIMEOUT敗北も通常の敗北と同じに反映する（呼び出し側でscoreを決める時点で吸収する）
 *
 * アルゴリズムは Mark Glickman "Example of the Glicko-2 system"
 * （https://www.glicko.net/glicko/glicko2.pdf）のstep 1〜8をそのまま実装する。
 * ここではDB/HTTPを一切知らない純粋計算だけを置き、永続化は ratingStore.ts が担う。
 */

/** rating/ratingDeviation/volatilityは常にこのGlicko-1相当スケール（rating≈1500付近）で保持する。 */
export interface Glicko2Rating {
  rating: number;
  ratingDeviation: number;
  volatility: number;
}

/** 引き分けは0.5、それ以外は1(勝ち)/0(負け)のみ。設計4.2で明示された3値以外は受け付けない。 */
export type Glicko2MatchScore = 0 | 0.5 | 1;

export interface Glicko2Opponent {
  rating: Glicko2Rating;
  score: Glicko2MatchScore;
}

export const GLICKO2_INITIAL_RATING: Readonly<Glicko2Rating> = Object.freeze({
  rating: 1500,
  ratingDeviation: 350,
  volatility: 0.06,
});

/** 設計4.2「最初の10戦は暫定表示」。アルゴリズム自体は変えず、表示側の判定にだけ使う。 */
export const GLICKO2_PROVISIONAL_GAME_THRESHOLD = 10;

export function isProvisionalRating(gamesPlayed: number): boolean {
  return gamesPlayed < GLICKO2_PROVISIONAL_GAME_THRESHOLD;
}

/** Glicko-1スケール(≈1500付近)とGlicko-2内部スケール(≈0付近)の変換係数。論文3章固定値。 */
const GLICKO2_SCALE = 173.7178;
/** volatilityの変化しやすさ。論文推奨レンジ0.3〜1.2の中央寄り。プレイテストで調整する想定。 */
const TAU = 0.5;
/** step 5の反復計算(Illinois algorithm)の収束判定。 */
const CONVERGENCE_EPSILON = 0.000001;

function assertFiniteRating(value: Glicko2Rating, label: string): void {
  if (
    !Number.isFinite(value.rating) ||
    !Number.isFinite(value.ratingDeviation) ||
    value.ratingDeviation <= 0 ||
    !Number.isFinite(value.volatility) ||
    value.volatility <= 0
  ) {
    throw new RangeError(`${label} must be a finite rating with positive ratingDeviation/volatility`);
  }
}

function assertScore(score: number, label: string): asserts score is Glicko2MatchScore {
  if (score !== 0 && score !== 0.5 && score !== 1) {
    throw new RangeError(`${label} must be 0, 0.5, or 1`);
  }
}

function toInternalScale(value: Glicko2Rating): { mu: number; phi: number } {
  return { mu: (value.rating - 1500) / GLICKO2_SCALE, phi: value.ratingDeviation / GLICKO2_SCALE };
}

function fromInternalScale(mu: number, phi: number): { rating: number; ratingDeviation: number } {
  return { rating: mu * GLICKO2_SCALE + 1500, ratingDeviation: phi * GLICKO2_SCALE };
}

/** 論文 step 3 の g(φ)。 */
function g(phi: number): number {
  return 1 / Math.sqrt(1 + (3 * phi * phi) / (Math.PI * Math.PI));
}

/** 論文 step 3 の E(μ, μj, φj)。 */
function expectedScore(mu: number, muOpponent: number, phiOpponent: number): number {
  return 1 / (1 + Math.exp(-g(phiOpponent) * (mu - muOpponent)));
}

/**
 * 1つのrating period分の更新（対戦相手0人以上、通常は1人）。
 * 対戦相手が0人（不戦）の場合はvolatility・ratingを変えずRDだけ広げる（論文 step 3 直前の注記）。
 */
export function updateGlicko2Rating(
  player: Glicko2Rating,
  opponents: readonly Glicko2Opponent[],
): Glicko2Rating {
  assertFiniteRating(player, 'player');
  opponents.forEach((opponent, index) => {
    assertFiniteRating(opponent.rating, `opponents[${index}].rating`);
    assertScore(opponent.score, `opponents[${index}].score`);
  });

  const { mu, phi } = toInternalScale(player);
  const sigma = player.volatility;

  if (opponents.length === 0) {
    const phiStar = Math.sqrt(phi * phi + sigma * sigma);
    const { rating, ratingDeviation } = fromInternalScale(mu, phiStar);
    return { rating, ratingDeviation, volatility: sigma };
  }

  const terms = opponents.map((opponent) => {
    const opponentInternal = toInternalScale(opponent.rating);
    const gj = g(opponentInternal.phi);
    const ej = expectedScore(mu, opponentInternal.mu, opponentInternal.phi);
    return { gj, ej, score: opponent.score };
  });

  // step 3: v (推定分散)
  const vInverse = terms.reduce((sum, term) => sum + term.gj * term.gj * term.ej * (1 - term.ej), 0);
  const v = 1 / vInverse;

  // step 4: Δ
  const delta = v * terms.reduce((sum, term) => sum + term.gj * (term.score - term.ej), 0);

  // step 5: 新しいvolatilityをIllinois algorithmで解く
  const a = Math.log(sigma * sigma);
  const deltaSquared = delta * delta;
  const phiSquared = phi * phi;

  const f = (x: number): number => {
    const ex = Math.exp(x);
    const numerator = ex * (deltaSquared - phiSquared - v - ex);
    const denominator = 2 * (phiSquared + v + ex) * (phiSquared + v + ex);
    return numerator / denominator - (x - a) / (TAU * TAU);
  };

  let lowerX = a;
  let upperX: number;
  if (deltaSquared > phiSquared + v) {
    upperX = Math.log(deltaSquared - phiSquared - v);
  } else {
    let k = 1;
    while (f(a - k * TAU) < 0) {
      k += 1;
    }
    upperX = a - k * TAU;
  }

  let fLower = f(lowerX);
  let fUpper = f(upperX);
  while (Math.abs(upperX - lowerX) > CONVERGENCE_EPSILON) {
    const midX = lowerX + ((lowerX - upperX) * fLower) / (fUpper - fLower);
    const fMid = f(midX);
    if (fMid * fUpper < 0) {
      lowerX = upperX;
      fLower = fUpper;
    } else {
      fLower /= 2;
    }
    upperX = midX;
    fUpper = fMid;
  }

  const newVolatility = Math.exp(lowerX / 2);

  // step 6-7: 新しいRD・rating
  const phiStar = Math.sqrt(phiSquared + newVolatility * newVolatility);
  const newPhi = 1 / Math.sqrt(1 / (phiStar * phiStar) + 1 / v);
  const newMu = mu + newPhi * newPhi * terms.reduce((sum, term) => sum + term.gj * (term.score - term.ej), 0);

  // step 8: Glicko-1スケールへ戻す
  const { rating, ratingDeviation } = fromInternalScale(newMu, newPhi);
  return { rating, ratingDeviation, volatility: newVolatility };
}

/**
 * 1対1、1試合分の便利関数。対戦したaccount2人それぞれのrating periodは
 * 「対戦相手1人だけ」になるため、updateGlicko2Ratingへ1件ずつ渡すのと同じ結果になる。
 */
export function applyGlicko2MatchResult(
  playerA: Glicko2Rating,
  playerB: Glicko2Rating,
  scoreA: Glicko2MatchScore,
): { a: Glicko2Rating; b: Glicko2Rating } {
  assertScore(scoreA, 'scoreA');
  const scoreB = (1 - scoreA) as Glicko2MatchScore;
  return {
    a: updateGlicko2Rating(playerA, [{ rating: playerB, score: scoreA }]),
    b: updateGlicko2Rating(playerB, [{ rating: playerA, score: scoreB }]),
  };
}
