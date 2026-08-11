import type { DuelSpaceActor, DuelSpaceResponse } from '@bravers/protocol';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DuelSpace } from '../src/pages/DuelSpace';
import { DuelSpaceTransportError, type DuelSpaceTransport } from '../src/online/duelSpaceTransport';

const NPC: DuelSpaceActor = {
  actorId: 'npc-slash' as DuelSpaceActor['actorId'],
  actorKind: 'npc',
  displayName: '剣聖の一閃',
  portraitKey: '1-A003-USR',
  status: 'open',
  interactions: ['battle'],
};

const PLAYER: DuelSpaceActor = {
  actorId: 'player-a1b2c3d4' as DuelSpaceActor['actorId'],
  actorKind: 'player',
  displayName: 'しろたぬきの42',
  portraitKey: 'player',
  status: 'open',
  interactions: [],
};

function response(actors: DuelSpaceActor[] = [NPC, PLAYER]): DuelSpaceResponse {
  return { type: 'duelSpace', updatedAtEpochMs: 1_723_000_000_000, actors };
}

class FakeDuelSpaceTransport implements DuelSpaceTransport {
  enterImpl: () => Promise<DuelSpaceResponse> = async () => response();
  leaveImpl: () => Promise<void> = async () => {};
  calls = { enter: 0, leave: 0 };
  enter(): Promise<DuelSpaceResponse> { this.calls.enter += 1; return this.enterImpl(); }
  leave(): Promise<void> { this.calls.leave += 1; return this.leaveImpl(); }
}

function findByText(renderer: ReactTestRenderer, text: string) {
  return renderer.root.findAll((node) =>
    typeof node.type === 'string' && node.children.some((child) => typeof child === 'string' && child.includes(text)),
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

describe('OLG-400: DuelSpace', () => {
  let renderer: ReactTestRenderer | null = null;

  afterEach(() => {
    act(() => { renderer?.unmount(); });
    renderer = null;
    vi.useRealTimers();
  });

  it('NPCとPLAYERを同じ一覧に表示し、NPCにはNPCバッジと対戦するボタンを出す', async () => {
    const transport = new FakeDuelSpaceTransport();
    act(() => {
      renderer = create(
        <DuelSpace transport={transport} onStartNpcBattle={async () => true} onExit={() => undefined} />,
      );
    });
    await flush();
    expect(transport.calls.enter).toBe(1);
    expect(findByText(renderer!, '剣聖の一閃')).not.toHaveLength(0);
    expect(findByText(renderer!, 'しろたぬきの42')).not.toHaveLength(0);
    expect(findByText(renderer!, 'NPC')).not.toHaveLength(0);
    expect(() => button(renderer!, '対戦する')).not.toThrow();
    // PLAYERには対戦するボタンを出さない（直接対戦申請は未実装のため）。
    expect(findByText(renderer!, '対戦申請は準備中')).not.toHaveLength(0);
  });

  it('対戦するを押すとonStartNpcBattleを呼び、失敗時はエラーメッセージを常に表示する', async () => {
    const transport = new FakeDuelSpaceTransport();
    let calls = 0;
    act(() => {
      renderer = create(
        <DuelSpace
          transport={transport}
          onStartNpcBattle={async () => { calls += 1; return false; }}
          onExit={() => undefined}
        />,
      );
    });
    await flush();
    act(() => { button(renderer!, '対戦する').props.onClick(); });
    await flush();
    expect(calls).toBe(1);
    expect(findByText(renderer!, '対戦を開始できませんでした。もう一度お試しください。')).not.toHaveLength(0);
  });

  it('初回取得に失敗しても画面を空白にせずエラーメッセージを出す', async () => {
    const transport = new FakeDuelSpaceTransport();
    transport.enterImpl = async () => { throw new DuelSpaceTransportError('DUEL_SPACE_ACCESS_UNAVAILABLE', 503); };
    act(() => {
      renderer = create(
        <DuelSpace transport={transport} onStartNpcBattle={async () => true} onExit={() => undefined} />,
      );
    });
    await flush();
    expect(findByText(renderer!, '通信エラーが発生しました。もう一度お試しください。')).not.toHaveLength(0);
  });

  it('unmount時にleaveを送る', async () => {
    const transport = new FakeDuelSpaceTransport();
    act(() => {
      renderer = create(
        <DuelSpace transport={transport} onStartNpcBattle={async () => true} onExit={() => undefined} />,
      );
    });
    await flush();
    act(() => { renderer!.unmount(); });
    renderer = null;
    await flush();
    expect(transport.calls.leave).toBe(1);
  });
});
