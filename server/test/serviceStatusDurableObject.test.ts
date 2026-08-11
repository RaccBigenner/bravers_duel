import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { type ServiceStatusDO } from '../src/status/serviceStatusDurableObject';

type ServiceStatusStub = DurableObjectStub<ServiceStatusDO>;

// DO自体はnameを検証しない（本番は`SERVICE_STATUS_DEFAULT_ID`固定の単一グローバル値）。
// testごとに別nameを使い、DO storageがtest間で共有され続けないようにする。
function status(name = crypto.randomUUID()): ServiceStatusStub {
  return env.SERVICE_STATUS_DO.get(env.SERVICE_STATUS_DO.idFromName(name));
}

describe('OLG-407 ServiceStatusDO', () => {
  it('未設定なら平常(normal)を返す', async () => {
    const stub = status();
    await expect(stub.get()).resolves.toEqual({
      type: 'serviceStatus',
      level: 'normal',
      message: null,
      disabledFeatures: [],
      updatedAtEpochMs: 0,
    });
  });

  it('setで書き換えた値がgetにそのまま反映される', async () => {
    const stub = status();
    const written = await stub.set({
      level: 'maintenance',
      message: '19:00-19:30 メンテナンス予定',
      disabledFeatures: ['duelSpace', 'quickMatch'],
    });
    expect(written.level).toBe('maintenance');
    expect(written.message).toBe('19:00-19:30 メンテナンス予定');
    expect(written.disabledFeatures).toEqual(['duelSpace', 'quickMatch']);
    expect(Number.isSafeInteger(written.updatedAtEpochMs)).toBe(true);
    await expect(stub.get()).resolves.toEqual(written);
  });

  it('連続setは常に最新値で上書きする（前の値は残らない）', async () => {
    const stub = status();
    await stub.set({ level: 'congested', message: null, disabledFeatures: [] });
    const second = await stub.set({ level: 'normal', message: null, disabledFeatures: [] });
    await expect(stub.get()).resolves.toEqual(second);
  });

  it('exact input schemaをfail closedに検証する', async () => {
    const stub = status();
    const outcomes: string[] = [];
    for (const input of [
      { level: 'down', message: null, disabledFeatures: [] },
      { level: 'normal', message: '', disabledFeatures: [] },
      { level: 'normal', message: null, disabledFeatures: ['chat'] },
      { level: 'normal', message: null, disabledFeatures: [], extra: true },
      {},
    ]) {
      try {
        await stub.set(input as never);
        outcomes.push('accepted');
      } catch (error) {
        outcomes.push(error instanceof Error ? error.message : 'unknown');
      }
    }
    expect(outcomes).toEqual([
      'SERVICE_STATUS_UPDATE_INPUT_INVALID',
      'SERVICE_STATUS_UPDATE_INPUT_INVALID',
      'SERVICE_STATUS_UPDATE_INPUT_INVALID',
      'SERVICE_STATUS_UPDATE_INPUT_INVALID',
      'SERVICE_STATUS_UPDATE_INPUT_INVALID',
    ]);
  });
});
