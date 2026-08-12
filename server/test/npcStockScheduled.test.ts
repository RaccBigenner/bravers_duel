import { describe, expect, it, vi } from 'vitest';
import {
  jstDateFromEpochMs,
  runDailyStockAdjustmentScheduled,
  type NpcStockScheduledDependencies,
} from '../src/ledger/npcStockScheduled';
import type { OwnershipBpLedgerStore } from '../src/ledger/ownershipBpLedgerStore';
import { generateOpaqueToken } from '../src/auth/sessionCrypto';
import type { SessionRuntimeBindings } from '../src/auth/sessionRuntimeConfig';

function keyring(keyVersion: number, byte: number): string {
  return JSON.stringify({
    activeVersion: keyVersion,
    keys: [{ keyVersion, material: generateOpaqueToken((bytes) => bytes.fill(byte)) }],
  });
}

function localBindings(): SessionRuntimeBindings {
  return {
    APP_ENV: 'local',
    APP_ORIGIN: 'http://127.0.0.1:8787',
    SUPABASE_URL: 'http://127.0.0.1:54321',
    SUPABASE_AUTH_KEY: 'sb_publishable_local-test',
    SUPABASE_SECRET_KEY: 'sb_secret_local-test',
    SESSION_HMAC_KEYS: keyring(1, 1),
    SESSION_ENCRYPTION_KEYS: keyring(2, 2),
  };
}

describe('OLG-209残り jstDateFromEpochMs', () => {
  it('UTC 19:00は同日ではなく翌日04:00 JSTになる', () => {
    // 2026-08-11T19:00:00Z + 9h = 2026-08-12T04:00:00 JST
    expect(jstDateFromEpochMs(Date.parse('2026-08-11T19:00:00Z'))).toBe('2026-08-12');
  });

  it('UTC 14:59は境界の1分前でまだ当日23:59 JST', () => {
    expect(jstDateFromEpochMs(Date.parse('2026-08-11T14:59:00Z'))).toBe('2026-08-11');
  });

  it('UTC 15:00は当日00:00 JSTちょうど', () => {
    expect(jstDateFromEpochMs(Date.parse('2026-08-11T15:00:00Z'))).toBe('2026-08-12');
  });

  it('月末をまたぐ加算も正しく繰り上がる', () => {
    // 2026-08-31T19:00:00Z + 9h = 2026-09-01T04:00:00 JST
    expect(jstDateFromEpochMs(Date.parse('2026-08-31T19:00:00Z'))).toBe('2026-09-01');
  });
});

describe('OLG-209残り runDailyStockAdjustmentScheduled', () => {
  it('bindingsからstoreを組み立て、scheduledTimeをJST日付へ変換して日次振り分けへ渡す', async () => {
    const store: OwnershipBpLedgerStore = {
      async issueCardInstance() {
        throw new Error('not used');
      },
      async transferCardInstance() {
        throw new Error('not used');
      },
      async recordBpTransaction() {
        throw new Error('not used');
      },
      async claimFreeStarter() {
        throw new Error('not used');
      },
      async reservePackOrder() {
        throw new Error('not used');
      },
      async finalizePackOrder() {
        throw new Error('not used');
      },
      async sellCardInstanceToNpc() {
        throw new Error('not used');
      },
      async buyCardInstanceFromNpc() {
        throw new Error('not used');
      },
      async recordAdminAuditLog() {
        throw new Error('not used');
      },
      async listNpcStockInstances() {
        return { sellable: [], archive: [] };
      },
    };
    const createLedgerStore = vi.fn(() => store);
    const dependencies = { createLedgerStore } satisfies NpcStockScheduledDependencies;

    const result = await runDailyStockAdjustmentScheduled(
      Date.parse('2026-08-11T19:00:00Z'),
      localBindings(),
      dependencies,
    );

    expect(createLedgerStore).toHaveBeenCalledOnce();
    expect(result.jstDate).toBe('2026-08-12');
    expect(result.adjustedCount).toBe(0);
  });

  it('bindingsが不正ならstoreを組み立てる前に投げる', async () => {
    const createLedgerStore = vi.fn();
    const dependencies = { createLedgerStore } satisfies NpcStockScheduledDependencies;

    await expect(
      runDailyStockAdjustmentScheduled(
        Date.parse('2026-08-11T19:00:00Z'),
        { ...localBindings(), SUPABASE_SECRET_KEY: undefined },
        dependencies,
      ),
    ).rejects.toThrow();
    expect(createLedgerStore).not.toHaveBeenCalled();
  });
});
