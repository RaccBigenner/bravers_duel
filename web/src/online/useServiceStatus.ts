import { useEffect, useState } from 'react';
import type { ServiceStatusResponse } from '@bravers/protocol';
import type { StatusTransport } from './statusTransport';

const DEFAULT_POLL_INTERVAL_MS = 30_000;

/** 一度も取得できていない間・取得に失敗した間のfallback値。機能を止めすぎない側に倒す。 */
export const NORMAL_SERVICE_STATUS: ServiceStatusResponse = {
  type: 'serviceStatus',
  level: 'normal',
  message: null,
  disabledFeatures: [],
  updatedAtEpochMs: 0,
};

/**
 * OLG-407: 障害/混雑/メンテナンス/機能停止の状態表示（G4）。
 * `useMatchRecovery`と同じ「hook（取得・poll）+ 表示コンポーネント（`StatusBanner`）」の分離。
 * `GET /status`を定期的に読み、`StatusBanner`とHomeのボタン活性/非活性の両方が使う値を
 * 1箇所へ集約する。取得に失敗しても画面を止めず、直前に取れていた値をそのまま保持する
 * （エラー時の空白防止・機能を止めすぎない側に倒す）。
 */
export function useServiceStatus(
  transport: StatusTransport,
  pollIntervalMs: number = DEFAULT_POLL_INTERVAL_MS,
): ServiceStatusResponse {
  const [status, setStatus] = useState<ServiceStatusResponse>(NORMAL_SERVICE_STATUS);

  useEffect(() => {
    let cancelled = false;
    const poll = () => {
      transport.get().then(
        (response) => {
          if (!cancelled) setStatus(response);
        },
        () => {
          // 通信エラーは直前の値を保持したまま次のpollに任せる（画面を止めない）。
        },
      );
    };
    poll();
    const timer = setInterval(poll, pollIntervalMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [transport, pollIntervalMs]);

  return status;
}
