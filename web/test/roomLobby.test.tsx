import {
  parseMatchId,
  type RoomResponse,
  type RoomSeatId,
  type RoomSpectateResponse,
  type RoomSpectatorInviteResponse,
  type RoomSpectatorProjectionResponse,
} from '@bravers/protocol';
import type { DeckList } from '@bravers/engine';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RoomLobby } from '../src/pages/RoomLobby';
import { RoomTransportError, type RoomTransport } from '../src/online/roomTransport';

const TEST_DECK: DeckList = { characterIds: ['c1', 'c2', 'c3'], cardIds: Array(40).fill('s1') };

function room(overrides: Partial<RoomResponse['room']> = {}, viewerSeat: RoomSeatId = 'host'): RoomResponse {
  return {
    type: 'room',
    viewerSeat,
    room: {
      code: overrides.code ?? 'ABCDEF',
      state: overrides.state ?? 'waiting_for_guest',
      hostReady: overrides.hostReady ?? false,
      guestReady: overrides.guestReady ?? false,
      matchId: overrides.matchId ?? null,
    },
  } as RoomResponse;
}

class FakeRoomTransport implements RoomTransport {
  createRoomImpl: () => Promise<RoomResponse> = async () => room();
  joinRoomImpl: (code: string) => Promise<RoomResponse> = async () => room({}, 'guest');
  markReadyImpl: (code: string, deck: DeckList) => Promise<RoomResponse> = async () => room({ hostReady: true, state: 'waiting_for_ready' });
  roomStateImpl: (code: string) => Promise<RoomResponse> = async () => room();
  issueSpectatorInviteImpl: (code: string) => Promise<RoomSpectatorInviteResponse> = async (code) =>
    ({ type: 'roomSpectatorInvite', code, spectatorToken: 'SPECTATORTOKEN01' }) as RoomSpectatorInviteResponse;
  spectateImpl: (code: string, spectatorToken: string) => Promise<RoomSpectateResponse> = async (code) =>
    ({ type: 'roomSpectate', spectatorCount: 1, room: { code, state: 'waiting_for_guest', matchId: null } }) as RoomSpectateResponse;
  spectateProjectionImpl: (code: string, spectatorToken: string) => Promise<RoomSpectatorProjectionResponse> = async () =>
    ({ type: 'roomSpectatorProjection', projection: null }) as RoomSpectatorProjectionResponse;
  calls: {
    createRoom: number;
    joinRoom: string[];
    markReady: string[];
    roomState: string[];
    issueSpectatorInvite: string[];
  } = {
    createRoom: 0,
    joinRoom: [],
    markReady: [],
    roomState: [],
    issueSpectatorInvite: [],
  };
  createRoom(): Promise<RoomResponse> { this.calls.createRoom += 1; return this.createRoomImpl(); }
  joinRoom(code: string): Promise<RoomResponse> { this.calls.joinRoom.push(code); return this.joinRoomImpl(code); }
  markReady(code: string, deck: DeckList): Promise<RoomResponse> { this.calls.markReady.push(code); return this.markReadyImpl(code, deck); }
  roomState(code: string): Promise<RoomResponse> { this.calls.roomState.push(code); return this.roomStateImpl(code); }
  issueSpectatorInvite(code: string): Promise<RoomSpectatorInviteResponse> {
    this.calls.issueSpectatorInvite.push(code);
    return this.issueSpectatorInviteImpl(code);
  }
  spectate(code: string, spectatorToken: string): Promise<RoomSpectateResponse> {
    return this.spectateImpl(code, spectatorToken);
  }
  spectateProjection(code: string, spectatorToken: string): Promise<RoomSpectatorProjectionResponse> {
    return this.spectateProjectionImpl(code, spectatorToken);
  }
}

function findByText(renderer: ReactTestRenderer, text: string) {
  return renderer.root.findAll((node) =>
    typeof node.type === 'string' && node.children.some((child) => typeof child === 'string' && child.includes(text)),
  );
}

function exactText(renderer: ReactTestRenderer, tag: string, text: string) {
  return renderer.root.findAll((node) =>
    node.type === tag && node.children.length === 1 && node.children[0] === text,
  );
}

function button(renderer: ReactTestRenderer, text: string) {
  const found = renderer.root.findAll((node) => node.type === 'button' && JSON.stringify(node.props.children).includes(text));
  if (found.length === 0) throw new Error(`button "${text}" not found`);
  return found[0]!;
}

async function flush() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

describe('OLG-300 Step G: RoomLobby', () => {
  let renderer: ReactTestRenderer | null = null;

  afterEach(() => {
    act(() => { renderer?.unmount(); });
    renderer = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('初期画面はルーム作成とコード参加の両方を出す', () => {
    const transport = new FakeRoomTransport();
    act(() => {
      renderer = create(
        <RoomLobby transport={transport} deck={TEST_DECK} onRoomReady={() => undefined} onExit={() => undefined} />,
      );
    });
    expect(() => button(renderer!, 'ルームを作る')).not.toThrow();
    expect(() => button(renderer!, 'コードで参加する')).not.toThrow();
  });

  it('ルーム作成後はコードとReadyボタンを表示する', async () => {
    const transport = new FakeRoomTransport();
    act(() => {
      renderer = create(
        <RoomLobby transport={transport} deck={TEST_DECK} onRoomReady={() => undefined} onExit={() => undefined} />,
      );
    });
    act(() => { button(renderer!, 'ルームを作る').props.onClick(); });
    await flush();
    expect(transport.calls.createRoom).toBe(1);
    expect(findByText(renderer!, 'ABCDEF')).toHaveLength(1);
    expect(findByText(renderer!, '未準備')).toHaveLength(1); // 相手は未参加のため「未参加」表示
    expect(findByText(renderer!, '未参加')).toHaveLength(1);
  });

  it('招待コード付きで開くと参加ボタンでjoinRoomを呼ぶ', async () => {
    const transport = new FakeRoomTransport();
    act(() => {
      renderer = create(
        <RoomLobby
          transport={transport}
          deck={TEST_DECK}
          initialCode="ZZZZZZ"
          onRoomReady={() => undefined}
          onExit={() => undefined}
        />,
      );
    });
    act(() => { button(renderer!, 'コードで参加する').props.onClick(); });
    await flush();
    expect(transport.calls.joinRoom).toEqual(['ZZZZZZ']);
    expect(findByText(renderer!, 'ABCDEF')).toHaveLength(1);
  });

  it('Readyを押すとmarkReadyを呼び、成功後は押せなくする', async () => {
    const transport = new FakeRoomTransport();
    act(() => {
      renderer = create(
        <RoomLobby transport={transport} deck={TEST_DECK} onRoomReady={() => undefined} onExit={() => undefined} />,
      );
    });
    act(() => { button(renderer!, 'ルームを作る').props.onClick(); });
    await flush();
    act(() => { button(renderer!, '準備完了にする').props.onClick(); });
    await flush();
    expect(transport.calls.markReady).toEqual(['ABCDEF']);
    const readyButton = button(renderer!, '準備完了しました');
    expect(readyButton.props.disabled).toBe(true);
  });

  it('参加者不在時はpollingでroomStateを呼び、相手参加/readyを反映する', async () => {
    vi.useFakeTimers();
    const transport = new FakeRoomTransport();
    let pollCount = 0;
    transport.roomStateImpl = async () => {
      pollCount += 1;
      return pollCount === 1
        ? room({ state: 'waiting_for_ready' })
        : room({ state: 'waiting_for_ready', guestReady: true });
    };
    act(() => {
      renderer = create(
        <RoomLobby
          transport={transport}
          deck={TEST_DECK}
          pollIntervalMs={1_000}
          onRoomReady={() => undefined}
          onExit={() => undefined}
        />,
      );
    });
    act(() => { button(renderer!, 'ルームを作る').props.onClick(); });
    await flush();

    await act(async () => { vi.advanceTimersByTime(1_000); await Promise.resolve(); await Promise.resolve(); });
    expect(transport.calls.roomState).toEqual(['ABCDEF']);
    expect(findByText(renderer!, '相手（招待した人）')).toHaveLength(1);

    await act(async () => { vi.advanceTimersByTime(1_000); await Promise.resolve(); await Promise.resolve(); });
    expect(exactText(renderer!, 'dd', '準備完了')).toHaveLength(1); // 相手側のみ準備完了
  });

  it('room.state===starting になったらonRoomReadyへmatchIdとseatを一度だけ渡す', async () => {
    vi.useFakeTimers();
    const matchId = parseMatchId('pvp-11111111-1111-4111-8111-111111111111');
    if (!matchId) throw new Error('invalid fixture matchId');
    const transport = new FakeRoomTransport();
    transport.roomStateImpl = async () => room({ state: 'starting', hostReady: true, guestReady: true, matchId });
    const onRoomReady = vi.fn();
    act(() => {
      renderer = create(
        <RoomLobby
          transport={transport}
          deck={TEST_DECK}
          pollIntervalMs={1_000}
          onRoomReady={onRoomReady}
          onExit={() => undefined}
        />,
      );
    });
    act(() => { button(renderer!, 'ルームを作る').props.onClick(); });
    await flush();
    await act(async () => { vi.advanceTimersByTime(1_000); await Promise.resolve(); await Promise.resolve(); });
    expect(onRoomReady).toHaveBeenCalledOnce();
    expect(onRoomReady).toHaveBeenCalledWith(matchId, 'host');
    expect(findByText(renderer!, 'まもなく対戦がはじまります')).toHaveLength(1);
  });

  it('poll中にROOM_NOT_FOUNDを受けたら見つからない画面へ落ちる', async () => {
    vi.useFakeTimers();
    const transport = new FakeRoomTransport();
    transport.roomStateImpl = async () => { throw new RoomTransportError('ROOM_NOT_FOUND', 404); };
    act(() => {
      renderer = create(
        <RoomLobby
          transport={transport}
          deck={TEST_DECK}
          pollIntervalMs={1_000}
          onRoomReady={() => undefined}
          onExit={() => undefined}
        />,
      );
    });
    act(() => { button(renderer!, 'ルームを作る').props.onClick(); });
    await flush();
    await act(async () => { vi.advanceTimersByTime(1_000); await Promise.resolve(); await Promise.resolve(); });
    expect(findByText(renderer!, 'このコードのルームが見つかりません。期限切れか、入力ミスの可能性があります。')).toHaveLength(1);
  });

  it('参加失敗時はエラーメッセージを出し、ルーム状態には遷移しない', async () => {
    const transport = new FakeRoomTransport();
    transport.joinRoomImpl = async () => { throw new RoomTransportError('ROOM_FULL', 409); };
    act(() => {
      renderer = create(
        <RoomLobby transport={transport} deck={TEST_DECK} initialCode="AAAAAA" onRoomReady={() => undefined} onExit={() => undefined} />,
      );
    });
    act(() => { button(renderer!, 'コードで参加する').props.onClick(); });
    await flush();
    expect(findByText(renderer!, 'このルームはすでに2人揃っています。')).toHaveLength(1);
    expect(findByText(renderer!, 'コードで参加する')).toHaveLength(1); // 選択画面のまま
  });

  it('OLG-305: hostは観戦者を招待ボタンを押すとissueSpectatorInviteを呼びURLをコピーする', async () => {
    // vitest.config.tsはenvironment: 'node'のためlocation/navigatorが無く、テスト側で最小限差し替える。
    vi.stubGlobal('location', new URL('https://bravers.example/'));
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const transport = new FakeRoomTransport();
    act(() => {
      renderer = create(
        <RoomLobby transport={transport} deck={TEST_DECK} onRoomReady={() => undefined} onExit={() => undefined} />,
      );
    });
    act(() => { button(renderer!, 'ルームを作る').props.onClick(); });
    await flush();
    act(() => { button(renderer!, '観戦者を招待').props.onClick(); });
    await flush();
    expect(transport.calls.issueSpectatorInvite).toEqual(['ABCDEF']);
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('#spectate=ABCDEF&token=SPECTATORTOKEN01'));
    expect(findByText(renderer!, '観戦URLをコピーしました')).toHaveLength(1);
  });

  it('OLG-305: guestには観戦者を招待ボタンを出さない', async () => {
    const transport = new FakeRoomTransport();
    act(() => {
      renderer = create(
        <RoomLobby transport={transport} deck={TEST_DECK} initialCode="ZZZZZZ" onRoomReady={() => undefined} onExit={() => undefined} />,
      );
    });
    act(() => { button(renderer!, 'コードで参加する').props.onClick(); });
    await flush();
    expect(() => button(renderer!, '観戦者を招待')).toThrow();
  });
});
