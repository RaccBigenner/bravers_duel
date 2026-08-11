import type { ServiceStatusResponse } from '@bravers/protocol';
import { act, create } from 'react-test-renderer';
import { describe, expect, it } from 'vitest';
import { StatusBanner } from '../src/online/StatusBanner';

function status(overrides: Partial<ServiceStatusResponse> = {}): ServiceStatusResponse {
  return {
    type: 'serviceStatus',
    level: 'normal',
    message: null,
    disabledFeatures: [],
    updatedAtEpochMs: 0,
    ...overrides,
  };
}

describe('OLG-407: StatusBanner', () => {
  it('level:normalでは何も描画しない（画面を圧迫しない）', () => {
    let renderer: ReturnType<typeof create>;
    act(() => { renderer = create(<StatusBanner status={status()} />); });
    expect(renderer!.toJSON()).toBeNull();
  });

  it('congested/incident/maintenanceでタイトルとmessageを出す', () => {
    const cases: Array<[ServiceStatusResponse['level'], string]> = [
      ['congested', '混雑しています'],
      ['incident', '障害が発生しています'],
      ['maintenance', 'メンテナンス中です'],
    ];
    for (const [level, title] of cases) {
      let renderer: ReturnType<typeof create>;
      act(() => {
        renderer = create(
          <StatusBanner status={status({ level, message: 'お知らせ本文' })} />,
        );
      });
      const text = JSON.stringify(renderer!.toJSON());
      expect(text, level).toContain(title);
      expect(text, level).toContain('お知らせ本文');
    }
  });

  it('incidentはrole=alert、それ以外はrole=statusにする', () => {
    let renderer: ReturnType<typeof create>;
    act(() => { renderer = create(<StatusBanner status={status({ level: 'incident' })} />); });
    const incidentAside = renderer!.root.findByProps({ role: 'alert' });
    expect(incidentAside).toBeTruthy();

    act(() => { renderer = create(<StatusBanner status={status({ level: 'maintenance' })} />); });
    const maintenanceAside = renderer!.root.findByProps({ role: 'status' });
    expect(maintenanceAside).toBeTruthy();
  });

  it('messageが無い場合は本文行を出さない', () => {
    let renderer: ReturnType<typeof create>;
    act(() => { renderer = create(<StatusBanner status={status({ level: 'maintenance', message: null })} />); });
    const spans = renderer!.root.findAllByType('span');
    expect(spans).toHaveLength(0);
  });
});
