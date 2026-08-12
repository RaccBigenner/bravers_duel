import { parseMatchId, type QueueResponse, type QueueStatusResponse } from '@bravers/protocol';
import type { DeckList } from '@bravers/engine';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuickMatch } from '../src/pages/QuickMatch';
import { QueueTransportError, type QueueTransport } from '../src/online/queueTransport';

const MATCH_ID = parseMatchId('pvp-11111111-1111-4111-8111-111111111111');
if (!MATCH_ID) throw new Error('invalid fixture matchId');

const DECK: DeckList = { characterIds: ['c1'], cardIds: Array(40).fill('s1') };

const WAITING: QueueResponse = { type: 'queue', state: 'waiting', matchId: null, seat: null };
const MATCHED: QueueResponse = { type: 'queue', state: 'matched', matchId: MATCH_ID, seat: 'first' };
const STATUS_NONE: QueueStatusResponse = { type: 'queueStatus', presence: 'none' };
const STATUS_AVAILABLE: QueueStatusResponse = { type: 'queueStatus', presence: 'available' };

class FakeQueueTransport implements QueueTransport {
  joinImpl: () => Promise<QueueResponse> = async () => WAITING;
  cancelImpl: () => Promise<void> = async () => undefined;
  statusImpl: () => Promise<QueueStatusResponse> = async () => STATUS_NONE;
  calls: { join: number; cancel: number; status: number } = { join: 0, cancel: 0, status: 0 };
  joinDecks: DeckList[] = [];
  join(deck: DeckList): Promise<QueueResponse> {
    this.calls.join += 1;
    this.joinDecks.push(deck);
    return this.joinImpl();
  }
  cancel(): Promise<void> { this.calls.cancel += 1; return this.cancelImpl(); }
  status(): Promise<QueueStatusResponse> { this.calls.status += 1; return this.statusImpl(); }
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

describe('OLG-402: QuickMatch', () => {
  let renderer: ReactTestRenderer | null = null;

  afterEach(() => {
    act(() => { renderer?.unmount(); });
    renderer = null;
    vi.useRealTimers();
  });

  it('マウント時に自動でjoinし、待機中の表示を出す', async () => {
    const transport = new FakeQueueTransport();
    act(() => {
      renderer = create(
        <QuickMatch transport={transport} deck={DECK} onMatched={() => undefined} onExit={() => undefined} />,
      );
    });
    await flush();
    expect(transport.calls.join).toBe(1);
    expect(findByText(renderer!, '対戦相手を探しています…')).toHaveLength(1);
    expect(() => button(renderer!, 'やめる')).not.toThrow();
  });

  it('一定間隔でjoinを呼び続け(heartbeat兼マッチング試行)、matchedになったらonMatchedを一度だけ呼ぶ', async () => {
    vi.useFakeTimers();
    const transport = new FakeQueueTransport();
    let pollCount = 0;
    transport.joinImpl = async () => {
      pollCount += 1;
      return pollCount <= 2 ? WAITING : MATCHED;
    };
    const onMatched = vi.fn();
    act(() => {
      renderer = create(
        <QuickMatch
          transport={transport}
          deck={DECK}
          pollIntervalMs={1_000}
          onMatched={onMatched}
          onExit={() => undefined}
        />,
      );
    });
    await flush();
    expect(transport.calls.join).toBe(1);

    await act(async () => { vi.advanceTimersByTime(1_000); await Promise.resolve(); await Promise.resolve(); });
    expect(transport.calls.join).toBe(2);
    expect(onMatched).not.toHaveBeenCalled();

    await act(async () => { vi.advanceTimersByTime(1_000); await Promise.resolve(); await Promise.resolve(); });
    expect(onMatched).toHaveBeenCalledOnce();
    expect(onMatched).toHaveBeenCalledWith(MATCH_ID, 'first');
    expect(findByText(renderer!, '対戦相手が見つかりました')).toHaveLength(1);
  });

  it('やめるを押すとcancelを呼びonExitへ遷移する', async () => {
    const transport = new FakeQueueTransport();
    const onExit = vi.fn();
    act(() => {
      renderer = create(
        <QuickMatch transport={transport} deck={DECK} onMatched={() => undefined} onExit={onExit} />,
      );
    });
    await flush();
    act(() => { button(renderer!, 'やめる').props.onClick(); });
    await flush();
    expect(transport.calls.cancel).toBeGreaterThanOrEqual(1);
    expect(onExit).toHaveBeenCalledOnce();
  });

  it('アンマウント時にmatchedへ至っていなければcancelを呼ぶ（離脱の後片付け）', async () => {
    const transport = new FakeQueueTransport();
    act(() => {
      renderer = create(
        <QuickMatch transport={transport} deck={DECK} onMatched={() => undefined} onExit={() => undefined} />,
      );
    });
    await flush();
    act(() => { renderer!.unmount(); });
    renderer = null;
    await flush();
    expect(transport.calls.cancel).toBe(1);
  });

  it('OLG-403: マウント時にstatusを一度読み、相手が待機中ならバッジを出す', async () => {
    const transport = new FakeQueueTransport();
    transport.statusImpl = async () => STATUS_AVAILABLE;
    act(() => {
      renderer = create(
        <QuickMatch transport={transport} deck={DECK} onMatched={() => undefined} onExit={() => undefined} />,
      );
    });
    await flush();
    expect(transport.calls.status).toBe(1);
    expect(findByText(renderer!, '相手が待機中')).toHaveLength(1);
  });

  it('OLG-403: 待機者がいなければ「待機者なし」バッジを出す', async () => {
    const transport = new FakeQueueTransport();
    transport.statusImpl = async () => STATUS_NONE;
    act(() => {
      renderer = create(
        <QuickMatch transport={transport} deck={DECK} onMatched={() => undefined} onExit={() => undefined} />,
      );
    });
    await flush();
    expect(findByText(renderer!, '待機者なし')).toHaveLength(1);
  });

  it('OLG-403: statusの取得に失敗してもバッジを出さないだけで待機自体は続ける', async () => {
    const transport = new FakeQueueTransport();
    transport.statusImpl = async () => { throw new QueueTransportError('NETWORK'); };
    act(() => {
      renderer = create(
        <QuickMatch transport={transport} deck={DECK} onMatched={() => undefined} onExit={() => undefined} />,
      );
    });
    await flush();
    expect(findByText(renderer!, '待機者なし')).toHaveLength(0);
    expect(findByText(renderer!, '相手が待機中')).toHaveLength(0);
    expect(findByText(renderer!, '対戦相手を探しています…')).toHaveLength(1);
  });

  it('通信エラー時は待機表示を保ったままエラーメッセージを出す（画面を真っ白にしない）', async () => {
    const transport = new FakeQueueTransport();
    transport.joinImpl = async () => { throw new QueueTransportError('NETWORK'); };
    act(() => {
      renderer = create(
        <QuickMatch transport={transport} deck={DECK} onMatched={() => undefined} onExit={() => undefined} />,
      );
    });
    await flush();
    expect(findByText(renderer!, '通信エラーが発生しました。回線を確認してください。')).toHaveLength(1);
    expect(findByText(renderer!, '対戦相手を探しています…')).toHaveLength(1);
  });
});
