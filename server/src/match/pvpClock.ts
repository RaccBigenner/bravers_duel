/**
 * OLG-303 PvPクロック（標準/ゆっくりpreset・reconnect/複数タブ）の判定ロジック。
 *
 * 仕様の正本: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 11.5「時間切れと切断」。
 * NPC戦（4.1）はこの節の対象外（idle suspendが別軸で働く）。全PvP（クイック対戦/ルーム/トーナメント）
 * へ共通の1つの判定仕組みを適用し、値だけをpresetで変える。
 *
 * サーバー時計だけを正とするため、このモジュールは呼び出し側から`nowEpochMs`を必ず注入される
 * 純粋関数として実装する（`Date.now()`をこのファイル内で直接呼ばない）。MatchDurableObjectへの
 * 実配線は別途行う（このモジュールは決定論的な判定ロジックのみを切り出したもの）。
 */

import type { MatchSeatId } from './matchDurableObject';

export type ClockPresetName = 'standard' | 'slow';

export interface ClockPreset {
  /** 通常の意思決定の上限（choice/play） */
  readonly decisionMs: number;
  /** guard割り込み待機の上限 */
  readonly guardMs: number;
  /** プレイヤー持ち時間（チェスクロック方式の合計） */
  readonly budgetMs: number;
  /** 一時切断猶予（切断1回ごとにリセットされる。1試合の累計ではない） */
  readonly disconnectGraceMs: number;
}

/**
 * 標準プリセット: クイック対戦・トーナメント・ルーム「標準」。
 * ゆっくりプリセット: ルームでのみ選択可能。他モードは標準固定。
 */
export const CLOCK_PRESETS: Readonly<Record<ClockPresetName, ClockPreset>> = Object.freeze({
  standard: Object.freeze({
    decisionMs: 60_000,
    guardMs: 30_000,
    budgetMs: 8 * 60_000,
    disconnectGraceMs: 90_000,
  }),
  slow: Object.freeze({
    decisionMs: 120_000,
    guardMs: 60_000,
    budgetMs: 20 * 60_000,
    disconnectGraceMs: 180_000,
  }),
});

/**
 * 意思決定の種類。フェーズ(choice→play→guard→charge)のうち、時間切れ判定の対象になる3種。
 * - guard: guard割り込み待機 → 時間切れはpass（小さな時間切れ）
 * - turnStartSkill: ターン開始能力の選択 → 時間切れはskip（小さな時間切れ）
 * - play: プレイ本体（choice/play/chargeを含む主要な行動機会）→ 時間切れはendPlay（大きな時間切れ）
 */
export type DecisionKind = 'guard' | 'turnStartSkill' | 'play';

export type AutoResolution = 'pass' | 'skip' | 'endPlay';

const AUTO_RESOLUTION_BY_KIND: Readonly<Record<DecisionKind, AutoResolution>> = Object.freeze({
  guard: 'pass',
  turnStartSkill: 'skip',
  play: 'endPlay',
});

/** 「大きな時間切れ」はendPlayだけ。pass/skipは敗北カウントへ含めない「小さな時間切れ」。 */
const IS_BIG_TIMEOUT: Readonly<Record<AutoResolution, boolean>> = Object.freeze({
  pass: false,
  skip: false,
  endPlay: true,
});

/** 連続の大きな時間切れがこの回数に達すると敗北 */
const BIG_TIMEOUT_STREAK_LOSS_THRESHOLD = 2;
/** 合計の大きな時間切れがこの回数に達すると敗北 */
const BIG_TIMEOUT_TOTAL_LOSS_THRESHOLD = 3;

export interface SeatClockState {
  readonly remainingBudgetMs: number;
  /** 切断時刻（epoch ms）。接続中はnull。 */
  readonly disconnectedAtEpochMs: number | null;
  readonly bigTimeoutStreak: number;
  readonly bigTimeoutTotal: number;
}

export interface PvpClockState {
  readonly preset: ClockPresetName;
  readonly seats: Readonly<Record<MatchSeatId, SeatClockState>>;
}

function createSeatClockState(preset: ClockPreset): SeatClockState {
  return {
    remainingBudgetMs: preset.budgetMs,
    disconnectedAtEpochMs: null,
    bigTimeoutStreak: 0,
    bigTimeoutTotal: 0,
  };
}

export function createPvpClockState(preset: ClockPresetName): PvpClockState {
  const config = CLOCK_PRESETS[preset];
  return {
    preset,
    seats: {
      'player-1': createSeatClockState(config),
      'player-2': createSeatClockState(config),
    },
  };
}

function otherSeat(seat: MatchSeatId): MatchSeatId {
  return seat === 'player-1' ? 'player-2' : 'player-1';
}

function withSeatState(
  state: PvpClockState,
  seat: MatchSeatId,
  next: SeatClockState,
): PvpClockState {
  return {
    preset: state.preset,
    seats: {
      ...state.seats,
      [seat]: next,
    },
  };
}

/**
 * 切断を記録する。切断1回ごとに猶予をリセットする仕様どおり、
 * 呼び出しのたびに`disconnectedAtEpochMs`を上書きする（累積しない）。
 */
export function applyDisconnect(
  state: PvpClockState,
  seat: MatchSeatId,
  nowEpochMs: number,
): PvpClockState {
  const seatState = state.seats[seat];
  return withSeatState(state, seat, { ...seatState, disconnectedAtEpochMs: nowEpochMs });
}

/** 再接続を記録する。以後は規則1（通常どおり60秒/30秒を待つ）へ戻る。 */
export function applyReconnect(state: PvpClockState, seat: MatchSeatId): PvpClockState {
  const seatState = state.seats[seat];
  if (seatState.disconnectedAtEpochMs === null) return state;
  return withSeatState(state, seat, { ...seatState, disconnectedAtEpochMs: null });
}

/** 複数タブ: 同一seatへの2本目以降の接続は、この状態機械には影響しない（接続本数を問わない）。 */
export function isSeatConnected(state: PvpClockState, seat: MatchSeatId): boolean {
  return state.seats[seat].disconnectedAtEpochMs === null;
}

function isPastDisconnectGrace(
  state: PvpClockState,
  seat: MatchSeatId,
  nowEpochMs: number,
): boolean {
  const seatState = state.seats[seat];
  if (seatState.disconnectedAtEpochMs === null) return false;
  const graceMs = CLOCK_PRESETS[state.preset].disconnectGraceMs;
  return nowEpochMs - seatState.disconnectedAtEpochMs >= graceMs;
}

export type DecisionEvaluation =
  | {
      readonly outcome: 'pending';
      readonly remainingBudgetMs: number;
    }
  | {
      readonly outcome: 'auto-resolve';
      readonly autoResolution: AutoResolution;
      readonly remainingBudgetMs: number;
      /** 規則2（猶予切れ）による即時自動処理かどうか */
      readonly immediate: boolean;
    }
  | {
      readonly outcome: 'timeout-loss';
      readonly reason: 'TIMEOUT';
      readonly remainingBudgetMs: 0;
    };

/**
 * 進行中の意思決定を評価する。呼び出し側（MatchDO）はcommand受理時・自動処理タイマー時の
 * どちらからも同じ関数を呼べる（判定の仕組みを1つにするという設計方針どおり）。
 *
 * 規則1: 意思決定中はチェスクロックが減る。切断の有無に関係ない。0になれば即座にTIMEOUT敗北。
 * 規則2: 再接続猶予を過ぎていれば、待ち時間0で即座に自動処理する。
 */
export function evaluateDecision(
  state: PvpClockState,
  seat: MatchSeatId,
  decisionKind: DecisionKind,
  decisionStartedEpochMs: number,
  nowEpochMs: number,
): DecisionEvaluation {
  const config = CLOCK_PRESETS[state.preset];
  const seatState = state.seats[seat];
  const elapsedMs = Math.max(0, nowEpochMs - decisionStartedEpochMs);

  // 規則1が常に優先: チェスクロックが尽きればその時点で即座にTIMEOUT敗北（再接続猶予より優先）。
  const clockConsumedMs = Math.min(elapsedMs, seatState.remainingBudgetMs);
  const remainingBudgetMs = seatState.remainingBudgetMs - clockConsumedMs;
  if (remainingBudgetMs <= 0) {
    return { outcome: 'timeout-loss', reason: 'TIMEOUT', remainingBudgetMs: 0 };
  }

  // 規則2: 再接続猶予を過ぎていれば待ち時間0で即座に自動処理。
  if (isPastDisconnectGrace(state, seat, nowEpochMs)) {
    return {
      outcome: 'auto-resolve',
      autoResolution: AUTO_RESOLUTION_BY_KIND[decisionKind],
      remainingBudgetMs,
      immediate: true,
    };
  }

  const perDecisionLimitMs = decisionKind === 'guard' ? config.guardMs : config.decisionMs;
  if (elapsedMs >= perDecisionLimitMs) {
    return {
      outcome: 'auto-resolve',
      autoResolution: AUTO_RESOLUTION_BY_KIND[decisionKind],
      remainingBudgetMs,
      immediate: false,
    };
  }

  return { outcome: 'pending', remainingBudgetMs };
}

export type ResolveOutcome =
  | { readonly result: 'continue' }
  | { readonly result: 'timeout-loss'; readonly loser: MatchSeatId; readonly reason: 'TIMEOUT' };

/**
 * 意思決定の確定（手動でのplayer行動、または上記auto-resolve）をチェスクロック残量へ反映し、
 * 大きな時間切れの連続/合計を更新する。手動でplay行動が取られた場合はstreakをリセットする。
 * 呼び出し側はTIMEOUT敗北系のoutcomeを受け取ったら、その場でmatch終局処理へつなぐ。
 */
export function resolveDecision(
  state: PvpClockState,
  seat: MatchSeatId,
  decisionKind: DecisionKind,
  params: { readonly remainingBudgetMs: number; readonly auto: boolean },
): { readonly state: PvpClockState; readonly outcome: ResolveOutcome } {
  const seatState = state.seats[seat];

  if (params.remainingBudgetMs <= 0) {
    const nextState = withSeatState(state, seat, { ...seatState, remainingBudgetMs: 0 });
    return {
      state: nextState,
      outcome: { result: 'timeout-loss', loser: seat, reason: 'TIMEOUT' },
    };
  }

  let bigTimeoutStreak = seatState.bigTimeoutStreak;
  let bigTimeoutTotal = seatState.bigTimeoutTotal;

  if (decisionKind === 'play') {
    if (params.auto) {
      bigTimeoutStreak += 1;
      bigTimeoutTotal += 1;
    } else {
      // 手動でplay行動が取られたので連続記録が途切れる（合計は減らさない）。
      bigTimeoutStreak = 0;
    }
  }
  // guard/turnStartSkillの自動処理（pass/skip）は「小さな時間切れ」で敗北カウントに含めない。

  const nextSeatState: SeatClockState = {
    ...seatState,
    remainingBudgetMs: params.remainingBudgetMs,
    bigTimeoutStreak,
    bigTimeoutTotal,
  };
  const nextState = withSeatState(state, seat, nextSeatState);

  if (
    bigTimeoutStreak >= BIG_TIMEOUT_STREAK_LOSS_THRESHOLD ||
    bigTimeoutTotal >= BIG_TIMEOUT_TOTAL_LOSS_THRESHOLD
  ) {
    return {
      state: nextState,
      outcome: { result: 'timeout-loss', loser: seat, reason: 'TIMEOUT' },
    };
  }

  return { state: nextState, outcome: { result: 'continue' } };
}

/** 相手seatを求めるヘルパー（終局判定で「離脱していない側が勝つ」を書く際に使う） */
export { otherSeat as opponentSeat };
