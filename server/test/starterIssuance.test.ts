import { describe, expect, it, vi } from 'vitest';
import type { StarterDefinition } from '@bravers/engine';
import { IssueFreeStarterError, issueFreeStarter } from '../src/ledger/starterIssuance';
import type {
  ClaimFreeStarterInput,
  ClaimFreeStarterResult,
  IssueCardInstanceInput,
  IssueCardInstanceResult,
  OwnershipBpLedgerStore,
} from '../src/ledger/ownershipBpLedgerStore';

const ACCOUNT_ID = '22222222-3333-4444-8555-666666666666';

// data/starters.json上の実starterはすべて status: 'candidate'(社長採決前)なので、
// 中身の組み立て(starterContents)だけ実物のdeckName('剣聖の一閃')を借り、statusはテスト用に released にする。
const RELEASED_SLASH: StarterDefinition = {
  starterId: 'STARTER_SLASH',
  version: 1,
  status: 'released',
  nameKey: 'starter.slash.name',
  name: '剣聖の一閃',
  playstyle: '攻め',
  summary: 'テスト用',
  deckName: '剣聖の一閃',
};

function fakeStore(overrides: Partial<OwnershipBpLedgerStore> = {}): OwnershipBpLedgerStore {
  const issued = new Map<string, IssueCardInstanceInput>();
  return {
    async issueCardInstance(input: IssueCardInstanceInput): Promise<IssueCardInstanceResult> {
      const existing = issued.get(input.instanceId);
      issued.set(input.instanceId, input);
      return {
        outcome: existing ? 'replay' : 'issued',
        instanceId: input.instanceId,
        publicSerialNo: issued.size,
        version: 1,
      };
    },
    async transferCardInstance() {
      throw new Error('not used by starterIssuance');
    },
    async recordBpTransaction() {
      throw new Error('not used by starterIssuance');
    },
    async claimFreeStarter(input: ClaimFreeStarterInput): Promise<ClaimFreeStarterResult> {
      return { outcome: 'claimed', starterId: input.starterId, starterVersion: input.starterVersion, referenceId: input.referenceId };
    },
    async reservePackOrder() {
      throw new Error('not used by starterIssuance');
    },
    async finalizePackOrder() {
      throw new Error('not used by starterIssuance');
    },
    async sellCardInstanceToNpc() {
      throw new Error('not used by starterIssuance');
    },
    async buyCardInstanceFromNpc() {
      throw new Error('not used by starterIssuance');
    },
    async recordAdminAuditLog() {
      throw new Error('not used by starterIssuance');
    },
    async listNpcStockInstances() {
      throw new Error('not used by starterIssuance');
    },
    ...overrides,
  };
}

describe('OLG-202 issueFreeStarter', () => {
  it('released starterの中身をすべてACCOUNT/AVAILABLEで発行する', async () => {
    const issueCardInstance = vi.fn(fakeStore().issueCardInstance);
    const store = fakeStore({ issueCardInstance });

    const result = await issueFreeStarter(store, {
      accountId: ACCOUNT_ID,
      starterId: 'STARTER_SLASH',
      catalog: [RELEASED_SLASH],
    });

    expect(result.outcome).toBe('issued');
    if (result.outcome !== 'issued') throw new Error('unreachable');
    expect(result.starterId).toBe('STARTER_SLASH');
    expect(result.instanceIds.length).toBeGreaterThan(0);
    expect(new Set(result.instanceIds).size).toBe(result.instanceIds.length);

    for (const call of issueCardInstance.mock.calls) {
      const input = call[0] as IssueCardInstanceInput;
      expect(input.ownerType).toBe('ACCOUNT');
      expect(input.ownerAccountId).toBe(ACCOUNT_ID);
      expect(input.state).toBe('AVAILABLE');
      expect(input.obtainedVia).toBe('STARTER_FREE');
    }
  });

  it('同じaccount/starterの再実行は同じinstance_idへ収束する(途中失敗からの再開が安全)', async () => {
    const seen: string[] = [];
    const store = fakeStore({
      issueCardInstance: async (input) => {
        seen.push(input.instanceId);
        return { outcome: 'issued', instanceId: input.instanceId, publicSerialNo: seen.length, version: 1 };
      },
    });

    const first = await issueFreeStarter(store, {
      accountId: ACCOUNT_ID,
      starterId: 'STARTER_SLASH',
      catalog: [RELEASED_SLASH],
    });
    const second = await issueFreeStarter(store, {
      accountId: ACCOUNT_ID,
      starterId: 'STARTER_SLASH',
      catalog: [RELEASED_SLASH],
    });

    expect(first.outcome).toBe('issued');
    expect(second.outcome).toBe('issued');
    if (first.outcome !== 'issued' || second.outcome !== 'issued') throw new Error('unreachable');
    expect(second.instanceIds).toEqual(first.instanceIds);
  });

  it('既に別starterをclaim済みならissueCardInstanceを呼ばずalready_claimedを返す', async () => {
    const issueCardInstance = vi.fn();
    const store = fakeStore({
      issueCardInstance,
      claimFreeStarter: async () => ({
        outcome: 'already_claimed',
        starterId: 'STARTER_CHOIR',
        starterVersion: 1,
        referenceId: `starter-free-${ACCOUNT_ID}`,
      }),
    });

    const result = await issueFreeStarter(store, {
      accountId: ACCOUNT_ID,
      starterId: 'STARTER_SLASH',
      catalog: [RELEASED_SLASH],
    });

    expect(result).toEqual({ outcome: 'already_claimed', claimedStarterId: 'STARTER_CHOIR' });
    expect(issueCardInstance).not.toHaveBeenCalled();
  });

  it('candidate状態(社長採決前)のstarterは配らずSTARTER_NOT_RELEASEDで拒否する', async () => {
    const store = fakeStore();
    await expect(
      issueFreeStarter(store, {
        accountId: ACCOUNT_ID,
        starterId: 'STARTER_SLASH',
        catalog: [{ ...RELEASED_SLASH, status: 'candidate' }],
      }),
    ).rejects.toThrow(IssueFreeStarterError);
  });

  it('存在しないstarterIdはSTARTER_NOT_FOUNDで拒否する', async () => {
    const store = fakeStore();
    await expect(
      issueFreeStarter(store, {
        accountId: ACCOUNT_ID,
        starterId: 'NOT_A_STARTER',
        catalog: [RELEASED_SLASH],
      }),
    ).rejects.toThrow(IssueFreeStarterError);
  });
});
