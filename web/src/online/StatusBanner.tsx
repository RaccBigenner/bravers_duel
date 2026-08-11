import type { ServiceStatusLevel, ServiceStatusResponse } from '@bravers/protocol';

/**
 * OLG-407: 障害/混雑/メンテナンス/機能停止の状態表示（G4）。
 * `RecoveryBanner`と同じ配色（`.recovery-banner`とその`muted`/`active`/`error`修飾）を再利用し、
 * 新しい色を増やさない（既存パレット再利用の掟）。全画面共通で見えるよう`App`の最上部に置く。
 */
const LEVEL_VARIANT: Record<Exclude<ServiceStatusLevel, 'normal'>, 'muted' | 'active' | 'error'> = {
  congested: 'muted',
  incident: 'error',
  maintenance: 'active',
};

const LEVEL_TITLE: Record<Exclude<ServiceStatusLevel, 'normal'>, string> = {
  congested: '混雑しています',
  incident: '障害が発生しています',
  maintenance: 'メンテナンス中です',
};

export function StatusBanner({ status }: { status: ServiceStatusResponse }) {
  if (status.level === 'normal') return null;
  const variant = LEVEL_VARIANT[status.level];
  return (
    <div className="status-banner-dock">
      <aside
        className={`recovery-banner status-banner ${variant}`}
        role={status.level === 'incident' ? 'alert' : 'status'}
        aria-live="polite"
        aria-atomic="true"
      >
        <div className="recovery-copy">
          <strong>{LEVEL_TITLE[status.level]}</strong>
          {status.message && <span>{status.message}</span>}
        </div>
      </aside>
    </div>
  );
}
