import { describe, expect, it } from 'vitest';
import {
  CLOCK_PRESETS,
  applyDisconnect,
  applyReconnect,
  createPvpClockState,
  evaluateDecision,
  isSeatConnected,
  resolveDecision,
} from '../src/match/pvpClock';

const START = 1_700_000_000_000;

describe('pvpClock presets（docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 11.5）', () => {
  it('標準プリセットは60秒/30秒/8分/90秒', () => {
    expect(CLOCK_PRESETS.standard).toEqual({
      decisionMs: 60_000,
      guardMs: 30_000,
      budgetMs: 8 * 60_000,
      disconnectGraceMs: 90_000,
    });
  });

  it('ゆっくりプリセットは120秒/60秒/20分/180秒（ルーム専用、呼び出し側で選択を制限する）', () => {
    expect(CLOCK_PRESETS.slow).toEqual({
      decisionMs: 120_000,
      guardMs: 60_000,
      budgetMs: 20 * 60_000,
      disconnectGraceMs: 180_000,
    });
  });

  it('createPvpClockStateは両seatへ満額の持ち時間・接続中状態を割り当てる', () => {
    const state = createPvpClockState('standard');
    expect(state.seats['player-1']).toEqual({
      remainingBudgetMs: 8 * 60_000,
      disconnectedAtEpochMs: null,
      bigTimeoutStreak: 0,
      bigTimeoutTotal: 0,
    });
    expect(state.seats['player-2'].remainingBudgetMs).toBe(8 * 60_000);
    expect(isSeatConnected(state, 'player-1')).toBe(true);
  });
});

describe('evaluateDecision: 通常の意思決定', () => {
  it('制限内はpendingで、経過分だけチェスクロックが仮に減る', () => {
    const state = createPvpClockState('standard');
    const evalResult = evaluateDecision(state, 'player-1', 'play', START, START + 10_000);
    expect(evalResult).toEqual({ outcome: 'pending', remainingBudgetMs: 8 * 60_000 - 10_000 });
  });

  it('guard待機は30秒(guardMs)で自動処理(pass)される。60秒(decisionMs)ではない', () => {
    const state = createPvpClockState('standard');
    const at29s = evaluateDecision(state, 'player-1', 'guard', START, START + 29_000);
    expect(at29s.outcome).toBe('pending');
    const at30s = evaluateDecision(state, 'player-1', 'guard', START, START + 30_000);
    expect(at30s).toMatchObject({ outcome: 'auto-resolve', autoResolution: 'pass', immediate: false });
  });

  it('ターン開始能力は60秒でskip、playは60秒でendPlay(大きな時間切れ)', () => {
    const state = createPvpClockState('standard');
    const skip = evaluateDecision(state, 'player-1', 'turnStartSkill', START, START + 60_000);
    expect(skip).toMatchObject({ outcome: 'auto-resolve', autoResolution: 'skip', immediate: false });
    const endPlay = evaluateDecision(state, 'player-1', 'play', START, START + 60_000);
    expect(endPlay).toMatchObject({ outcome: 'auto-resolve', autoResolution: 'endPlay', immediate: false });
  });
});

describe('evaluateDecision: 規則1（チェスクロック0で即座にTIMEOUT敗北）', () => {
  it('90秒の再接続猶予が残っていてもチェスクロックが尽きれば即座にTIMEOUT敗北（再接続を待たない）', () => {
    let state = createPvpClockState('standard');
    state = applyDisconnect(state, 'player-1', START); // 猶予はまだ90秒残っている
    const nearBudgetExhausted = START + 8 * 60_000 - 1_000; // 持ち時間があと1秒
    const result = evaluateDecision(state, 'player-1', 'play', START, nearBudgetExhausted + 2_000);
    expect(result).toEqual({ outcome: 'timeout-loss', reason: 'TIMEOUT', remainingBudgetMs: 0 });
  });
});

describe('evaluateDecision/resolveDecision: 規則2（再接続猶予切れは待ち時間0で即座に自動処理）', () => {
  it('猶予90秒以内の再接続なら通常どおり60秒/30秒を待つ（規則1へ戻る）', () => {
    let state = createPvpClockState('standard');
    state = applyDisconnect(state, 'player-1', START);
    state = applyReconnect(state, 'player-1');
    const result = evaluateDecision(state, 'player-1', 'play', START, START + 10_000);
    expect(result.outcome).toBe('pending');
  });

  it('猶予90秒を過ぎたまま意思決定中だと、60秒/30秒を待たず即座に自動処理される', () => {
    let state = createPvpClockState('standard');
    state = applyDisconnect(state, 'player-1', START);
    // 猶予90秒を過ぎた直後、まだ通常のdecisionMs(60秒)には遠く届いていない経過時間
    const result = evaluateDecision(state, 'player-1', 'play', START, START + 91_000);
    expect(result).toMatchObject({ outcome: 'auto-resolve', autoResolution: 'endPlay', immediate: true });
  });

  it('猶予切れの後に改めて意思決定が回ってきた場合も同じ扱い（待ち時間0で即座に自動処理）', () => {
    let state = createPvpClockState('standard');
    state = applyDisconnect(state, 'player-1', START);
    const pastGraceNow = START + 200_000; // 猶予90秒をとっくに過ぎている
    const newDecisionStartedAt = pastGraceNow; // ちょうど今回ってきた意思決定
    const result = evaluateDecision(state, 'player-1', 'guard', newDecisionStartedAt, pastGraceNow);
    expect(result).toMatchObject({ outcome: 'auto-resolve', autoResolution: 'pass', immediate: true });
  });
});

describe('applyDisconnect: 切断1回ごとに猶予がリセットされる（累積しない）', () => {
  it('80秒後に再度切断イベントが来ると猶予の起点が更新される', () => {
    let state = createPvpClockState('standard');
    state = applyDisconnect(state, 'player-1', START);
    state = applyDisconnect(state, 'player-1', START + 80_000); // 起点がここへリセット
    // 元の起点(START)基準なら91秒後は猶予(90秒)切れだが、リセット後の起点(START+80s)基準では
    // まだ11秒しか経っておらず猶予内。意思決定自体もguardMs(30秒)以内に収まる短い経過にする。
    const decisionStartedAt = START + 85_000;
    const result = evaluateDecision(state, 'player-1', 'guard', decisionStartedAt, START + 91_000);
    expect(result.outcome).toBe('pending');
  });

  it('isSeatConnectedは切断中はfalse、再接続でtrueに戻る', () => {
    let state = createPvpClockState('standard');
    expect(isSeatConnected(state, 'player-1')).toBe(true);
    state = applyDisconnect(state, 'player-1', START);
    expect(isSeatConnected(state, 'player-1')).toBe(false);
    state = applyReconnect(state, 'player-1');
    expect(isSeatConnected(state, 'player-1')).toBe(true);
  });
});

describe('resolveDecision: 大きな時間切れの連続2回/合計3回で敗北', () => {
  it('連続2回のendPlay自動処理で敗北する', () => {
    let state = createPvpClockState('standard');
    const first = resolveDecision(state, 'player-1', 'play', { remainingBudgetMs: 100_000, auto: true });
    expect(first.outcome).toEqual({ result: 'continue' });
    state = first.state;

    const second = resolveDecision(state, 'player-1', 'play', { remainingBudgetMs: 90_000, auto: true });
    expect(second.outcome).toEqual({ result: 'timeout-loss', loser: 'player-1', reason: 'TIMEOUT' });
  });

  it('手動でplay行動を取ると連続記録はリセットされる（合計は減らない）', () => {
    let state = createPvpClockState('standard');
    let step = resolveDecision(state, 'player-1', 'play', { remainingBudgetMs: 100_000, auto: true });
    state = step.state;
    expect(state.seats['player-1'].bigTimeoutStreak).toBe(1);

    step = resolveDecision(state, 'player-1', 'play', { remainingBudgetMs: 95_000, auto: false });
    state = step.state;
    expect(step.outcome).toEqual({ result: 'continue' });
    expect(state.seats['player-1'].bigTimeoutStreak).toBe(0);
    expect(state.seats['player-1'].bigTimeoutTotal).toBe(1);
  });

  it('連続せず合計3回のendPlay自動処理でも敗北する', () => {
    let state = createPvpClockState('standard');
    for (const budget of [100_000, 95_000] as const) {
      state = resolveDecision(state, 'player-1', 'play', { remainingBudgetMs: budget, auto: true }).state;
      state = resolveDecision(state, 'player-1', 'play', { remainingBudgetMs: budget - 1, auto: false }).state; // streakをリセット
    }
    expect(state.seats['player-1'].bigTimeoutStreak).toBe(0);
    expect(state.seats['player-1'].bigTimeoutTotal).toBe(2);

    const third = resolveDecision(state, 'player-1', 'play', { remainingBudgetMs: 80_000, auto: true });
    expect(third.outcome).toEqual({ result: 'timeout-loss', loser: 'player-1', reason: 'TIMEOUT' });
  });

  it('guard/turnStartSkillの自動処理（小さな時間切れ）は敗北カウントへ含めない', () => {
    let state = createPvpClockState('standard');
    for (let i = 0; i < 5; i += 1) {
      state = resolveDecision(state, 'player-1', 'guard', { remainingBudgetMs: 100_000 - i, auto: true }).state;
    }
    expect(state.seats['player-1'].bigTimeoutStreak).toBe(0);
    expect(state.seats['player-1'].bigTimeoutTotal).toBe(0);
  });

  it('remainingBudgetMsが0以下ならstreak/total計算より先にTIMEOUT敗北を返す', () => {
    const state = createPvpClockState('standard');
    const result = resolveDecision(state, 'player-1', 'guard', { remainingBudgetMs: 0, auto: true });
    expect(result.outcome).toEqual({ result: 'timeout-loss', loser: 'player-1', reason: 'TIMEOUT' });
  });

  it('player-1の記録はplayer-2へ影響しない（seat単位で独立）', () => {
    let state = createPvpClockState('standard');
    state = resolveDecision(state, 'player-1', 'play', { remainingBudgetMs: 100_000, auto: true }).state;
    state = resolveDecision(state, 'player-1', 'play', { remainingBudgetMs: 90_000, auto: true }).state; // player-1敗北相当
    expect(state.seats['player-2']).toEqual({
      remainingBudgetMs: 8 * 60_000,
      disconnectedAtEpochMs: null,
      bigTimeoutStreak: 0,
      bigTimeoutTotal: 0,
    });
  });
});
