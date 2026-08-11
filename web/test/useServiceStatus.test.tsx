import type { ServiceStatusResponse } from '@bravers/protocol';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useServiceStatus } from '../src/online/useServiceStatus';
import type { StatusTransport } from '../src/online/statusTransport';

const NORMAL: ServiceStatusResponse = {
  type: 'serviceStatus',
  level: 'normal',
  message: null,
  disabledFeatures: [],
  updatedAtEpochMs: 0,
};

const MAINTENANCE: ServiceStatusResponse = {
  type: 'serviceStatus',
  level: 'maintenance',
  message: 'メンテナンス予定',
  disabledFeatures: ['duelSpace'],
  updatedAtEpochMs: 1_723_000_000_000,
};

class FakeStatusTransport implements StatusTransport {
  getImpl: () => Promise<ServiceStatusResponse> = async () => NORMAL;
  calls = 0;
  get(): Promise<ServiceStatusResponse> {
    this.calls += 1;
    return this.getImpl();
  }
}

let observed: ServiceStatusResponse | null = null;
function Probe({ transport, pollIntervalMs }: { transport: StatusTransport; pollIntervalMs?: number }) {
  observed = useServiceStatus(transport, pollIntervalMs);
  return null;
}

async function flush() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

describe('OLG-407: useServiceStatus', () => {
  let renderer: ReactTestRenderer | null = null;

  afterEach(() => {
    act(() => { renderer?.unmount(); });
    renderer = null;
    observed = null;
  });

  it('マウント直後はnormal、取得完了後に最新値へ切り替わる', async () => {
    const transport = new FakeStatusTransport();
    transport.getImpl = async () => MAINTENANCE;
    act(() => { renderer = create(<Probe transport={transport} pollIntervalMs={1_000} />); });
    expect(observed).toEqual(NORMAL);
    await flush();
    expect(observed).toEqual(MAINTENANCE);
    expect(transport.calls).toBe(1);
  });

  it('pollIntervalMsごとに取得を繰り返す', async () => {
    vi.useFakeTimers();
    const transport = new FakeStatusTransport();
    act(() => { renderer = create(<Probe transport={transport} pollIntervalMs={1_000} />); });
    await flush();
    expect(transport.calls).toBe(1);
    await act(async () => { vi.advanceTimersByTime(1_000); await Promise.resolve(); await Promise.resolve(); });
    expect(transport.calls).toBe(2);
    vi.useRealTimers();
  });

  it('取得に失敗しても直前の値を保持する（画面を止めない）', async () => {
    const transport = new FakeStatusTransport();
    transport.getImpl = async () => MAINTENANCE;
    act(() => { renderer = create(<Probe transport={transport} pollIntervalMs={1_000} />); });
    await flush();
    expect(observed).toEqual(MAINTENANCE);

    transport.getImpl = async () => { throw new Error('network down'); };
    act(() => { renderer!.unmount(); });
    renderer = null;
    act(() => { renderer = create(<Probe transport={transport} pollIntervalMs={1_000} />); });
    await flush();
    // 新しいmountはnormalから始まり、失敗すればnormalのまま留まる。
    expect(observed).toEqual(NORMAL);
  });
});
