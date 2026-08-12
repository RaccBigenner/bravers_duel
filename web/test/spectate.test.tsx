import {
  parseMatchId,
  parseMatchRevision,
  parseRoomCode,
  MATCH_SPECTATOR_PROJECTION_VERSION,
  MATCH_VIEWER_EVENT_VERSION,
  type MatchSpectatorPlayerBoardProjection,
  type MatchSpectatorProjection,
  type RoomSpectateResponse,
  type RoomSpectatorProjectionResponse,
} from '@bravers/protocol';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Spectate, type SpectateTransport } from '../src/pages/Spectate';
import { RoomTransportError } from '../src/online/roomTransport';

/**
 * OLG-305 残り: Web UI（観戦者用画面）のテスト。roomLobby.test.tsxと同じreact-test-rendererの
 * fakeパターンを使う。
 */

const MATCH_ID = parseMatchId('pvp-11111111-1111-4111-8111-111111111111');
if (!MATCH_ID) throw new Error('invalid fixture matchId');
const REVISION = parseMatchRevision(1);
if (!REVISION) throw new Error('invalid fixture revision');

function board(overrides: Partial<MatchSpectatorPlayerBoardProjection> = {}, player: 0 | 1 = 0): MatchSpectatorPlayerBoardProjection {
  return {
    player,
    deckCount: overrides.deckCount ?? 30,
    hand: overrides.hand ?? { visibility: 'hidden', count: 5 },
    trash: overrides.trash ?? [],
    apCount: overrides.apCount ?? 2,
    characters: overrides.characters ?? [],
    actorSlot: overrides.actorSlot ?? 0,
    skillsUsedThisTurn: overrides.skillsUsedThisTurn ?? 0,
    nextSkillCostDelta: overrides.nextSkillCostDelta ?? 0,
    nextDrawDelta: overrides.nextDrawDelta ?? 0,
    actorLockUntilTurn: overrides.actorLockUntilTurn ?? 0,
    incomingDamageReduction: overrides.incomingDamageReduction ?? null,
    chargedThisTurn: overrides.chargedThisTurn ?? 0,
  };
}

function projection(overrides: Partial<MatchSpectatorProjection> = {}): MatchSpectatorProjection {
  return {
    type: 'matchSpectatorProjection',
    projectionVersion: MATCH_SPECTATOR_PROJECTION_VERSION,
    matchId: MATCH_ID!,
    revision: REVISION!,
    viewerEventVersion: MATCH_VIEWER_EVENT_VERSION,
    eventSequence: 0,
    contentVersion: 'test',
    formatVersionId: 'test-format',
    turn: overrides.turn ?? 1,
    activePlayer: overrides.activePlayer ?? 0,
    phase: overrides.phase ?? 'play',
    firstPlayer: overrides.firstPlayer ?? 0,
    pendingAttack: overrides.pendingAttack ?? null,
    field: overrides.field ?? null,
    players: overrides.players ?? [board({}, 0), board({}, 1)],
    winner: overrides.winner ?? null,
    endReason: overrides.endReason ?? null,
    terminal: overrides.terminal ?? null,
  };
}

class FakeSpectateTransport implements SpectateTransport {
  spectateImpl: (code: string, token: string) => Promise<RoomSpectateResponse> = async (code) => ({
    type: 'roomSpectate',
    spectatorCount: 4,
    room: { code: parseRoomCode(code)!, state: 'starting', matchId: MATCH_ID! },
  });
  spectateProjectionImpl: (code: string, token: string) => Promise<RoomSpectatorProjectionResponse> = async () => ({
    type: 'roomSpectatorProjection',
    projection: projection(),
  });
  calls: { spectate: string[]; spectateProjection: number } = { spectate: [], spectateProjection: 0 };
  spectate(code: string, token: string): Promise<RoomSpectateResponse> {
    this.calls.spectate.push(code);
    return this.spectateImpl(code, token);
  }
  spectateProjection(code: string, token: string): Promise<RoomSpectatorProjectionResponse> {
    this.calls.spectateProjection += 1;
    return this.spectateProjectionImpl(code, token);
  }
}

function findByText(renderer: ReactTestRenderer, text: string) {
  return renderer.root.findAll((node) =>
    typeof node.type === 'string' && node.children.some((child) => typeof child === 'string' && child.includes(text)),
  );
}

async function flush() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

describe('OLG-305 残り: Spectate（観戦者用Web UI）', () => {
  let renderer: ReactTestRenderer | null = null;

  afterEach(() => {
    act(() => { renderer?.unmount(); });
    renderer = null;
    vi.useRealTimers();
  });

  it('マウント時にspectateを一度だけ呼び、盤面をpollingで表示する', async () => {
    vi.useFakeTimers();
    const transport = new FakeSpectateTransport();
    act(() => {
      renderer = create(
        <Spectate transport={transport} code="ABCDEF" spectatorToken={'A'.repeat(16)} pollIntervalMs={1_000} onExit={() => undefined} />,
      );
    });
    await flush();
    expect(transport.calls.spectate).toEqual(['ABCDEF']);
    expect(transport.calls.spectateProjection).toBe(1); // joinしたら即1回取得する
    expect(findByText(renderer!, '観戦者 4人')).toHaveLength(1);
    expect(findByText(renderer!, 'ホスト')).toHaveLength(1);
    expect(findByText(renderer!, 'ゲスト')).toHaveLength(1);

    await act(async () => { vi.advanceTimersByTime(1_000); await Promise.resolve(); await Promise.resolve(); });
    expect(transport.calls.spectateProjection).toBe(2);
  });

  it('対戦がまだ始まっていない(projection: null)間は待機表示にする', async () => {
    const transport = new FakeSpectateTransport();
    transport.spectateProjectionImpl = async () => ({ type: 'roomSpectatorProjection', projection: null });
    act(() => {
      renderer = create(
        <Spectate transport={transport} code="ABCDEF" spectatorToken={'A'.repeat(16)} onExit={() => undefined} />,
      );
    });
    await flush();
    expect(findByText(renderer!, '対戦の開始を待っています…')).toHaveLength(1);
  });

  it('招待tokenが無効(join失敗)ならエラー画面にしポーリングを開始しない', async () => {
    const transport = new FakeSpectateTransport();
    transport.spectateImpl = async () => { throw new RoomTransportError('ROOM_SPECTATE_TOKEN_INVALID', 403); };
    act(() => {
      renderer = create(
        <Spectate transport={transport} code="ABCDEF" spectatorToken={'A'.repeat(16)} onExit={() => undefined} />,
      );
    });
    await flush();
    expect(findByText(renderer!, '観戦用の招待URLが無効です。ホストから最新のURLをもらってください。')).toHaveLength(1);
    expect(transport.calls.spectateProjection).toBe(0);
  });

  it('終局したらresultを表示する', async () => {
    const transport = new FakeSpectateTransport();
    transport.spectateProjectionImpl = async () => ({
      type: 'roomSpectatorProjection',
      projection: projection({
        winner: 0,
        terminal: { state: 'finished', winner: 0, reason: 'wipeout' },
      }),
    });
    act(() => {
      renderer = create(
        <Spectate transport={transport} code="ABCDEF" spectatorToken={'A'.repeat(16)} onExit={() => undefined} />,
      );
    });
    await flush();
    expect(findByText(renderer!, 'ホストの勝利')).toHaveLength(1);
  });

  it('戻るボタンでonExitを呼ぶ', async () => {
    const transport = new FakeSpectateTransport();
    const onExit = vi.fn();
    act(() => {
      renderer = create(
        <Spectate transport={transport} code="ABCDEF" spectatorToken={'A'.repeat(16)} onExit={onExit} />,
      );
    });
    await flush();
    const exitButtons = renderer!.root.findAll(
      (node) => node.type === 'button' && JSON.stringify(node.props.children).includes('ホームへ戻る'),
    );
    expect(exitButtons.length).toBeGreaterThan(0);
    act(() => { exitButtons[0]!.props.onClick(); });
    expect(onExit).toHaveBeenCalledOnce();
  });
});
