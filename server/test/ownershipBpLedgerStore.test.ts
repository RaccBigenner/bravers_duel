import { describe, expect, it, vi } from 'vitest';
import {
  OwnershipBpLedgerError,
  SupabaseOwnershipBpLedgerStore,
  type ClaimFreeStarterInput,
  type IssueCardInstanceInput,
  type RecordBpTransactionInput,
  type TransferCardInstanceInput,
} from '../src/ledger/ownershipBpLedgerStore';
import type { SessionStoreCredential } from '../src/auth/supabaseSessionStore';

const INSTANCE_ID = '11111111-2222-4333-8444-555555555555';
const ACCOUNT_ID = '22222222-3333-4444-8555-666666666666';
const SECRET = 'sb_secret_server-only-sentinel';
const credential: SessionStoreCredential = {
  environment: 'local',
  supabaseUrl: 'http://127.0.0.1:54321',
  secretKey: SECRET,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function issueInput(overrides: Partial<IssueCardInstanceInput> = {}): IssueCardInstanceInput {
  return {
    instanceId: INSTANCE_ID,
    printingId: '1-A001-LSR',
    ownerType: 'ACCOUNT',
    ownerAccountId: ACCOUNT_ID,
    state: 'AVAILABLE',
    finish: 'STANDARD',
    obtainedVia: 'STARTER',
    obtainedReferenceId: 'starter-order-1',
    actorType: 'SYSTEM',
    reason: 'STARTER_GRANT',
    referenceType: 'STARTER_ORDER',
    referenceId: 'starter-order-1',
    ...overrides,
  };
}

function transferInput(overrides: Partial<TransferCardInstanceInput> = {}): TransferCardInstanceInput {
  return {
    instanceId: INSTANCE_ID,
    expectedOwnerType: 'ACCOUNT',
    expectedOwnerAccountId: ACCOUNT_ID,
    expectedState: 'AVAILABLE',
    toOwnerType: 'SYSTEM_SHOP',
    toOwnerAccountId: null,
    toState: 'SYSTEM_STOCK',
    actorType: 'ACCOUNT',
    reason: 'NPC_SELL',
    referenceType: 'SINGLE_MARKET_ORDER',
    referenceId: 'order-1',
    ...overrides,
  };
}

function bpInput(overrides: Partial<RecordBpTransactionInput> = {}): RecordBpTransactionInput {
  return {
    accountId: ACCOUNT_ID,
    delta: 18,
    reason: 'MATCH_COMPLETE',
    referenceType: 'MATCH',
    referenceId: 'match-1',
    idempotencyKey: `bp_MATCH_COMPLETE_match-1_${ACCOUNT_ID}`,
    ...overrides,
  };
}

function claimInput(overrides: Partial<ClaimFreeStarterInput> = {}): ClaimFreeStarterInput {
  return {
    accountId: ACCOUNT_ID,
    starterId: 'STARTER_SLASH',
    starterVersion: 1,
    referenceId: `starter-free-${ACCOUNT_ID}`,
    ...overrides,
  };
}

describe('OLG-200 ownership/BP ledger store', () => {
  it('issueCardInstanceがsecret keyでRPCを叩きissued/replayを型で返す', async () => {
    const fetchMock = vi.fn(async () =>
      json({ state: 'issued', instance_id: INSTANCE_ID, public_serial_no: 7, version: 1 }),
    );
    const store = new SupabaseOwnershipBpLedgerStore(credential, { fetch: fetchMock });

    await expect(store.issueCardInstance(issueInput())).resolves.toEqual({
      outcome: 'issued',
      instanceId: INSTANCE_ID,
      publicSerialNo: 7,
      version: 1,
    });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:54321/rest/v1/rpc/issue_card_instance');
    expect(new Headers(init.headers).get('apikey')).toBe(SECRET);
    expect(JSON.parse(String(init.body))).toEqual({
      p_instance_id: INSTANCE_ID,
      p_printing_id: '1-A001-LSR',
      p_owner_type: 'ACCOUNT',
      p_owner_account_id: ACCOUNT_ID,
      p_state: 'AVAILABLE',
      p_finish: 'STANDARD',
      p_obtained_via: 'STARTER',
      p_obtained_reference_id: 'starter-order-1',
      p_actor_type: 'SYSTEM',
      p_reason: 'STARTER_GRANT',
      p_reference_type: 'STARTER_ORDER',
      p_reference_id: 'starter-order-1',
    });
  });

  it('issueCardInstanceはowner_typeとaccount_idの対応が崩れるとRPCを呼ばず拒否する', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'issued' }));
    const store = new SupabaseOwnershipBpLedgerStore(credential, { fetch: fetchMock });

    await expect(
      store.issueCardInstance(issueInput({ ownerType: 'SYSTEM_SHOP', ownerAccountId: ACCOUNT_ID })),
    ).rejects.toThrow(OwnershipBpLedgerError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('issueCardInstanceは未知のstateをRESPONSE_INVALIDとして拒否する', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'unexpected' }));
    const store = new SupabaseOwnershipBpLedgerStore(credential, { fetch: fetchMock });

    await expect(store.issueCardInstance(issueInput())).rejects.toMatchObject({
      code: 'OWNERSHIP_BP_LEDGER_RESPONSE_INVALID',
    });
  });

  it('transferCardInstanceがtransferred結果をnull所有者含め型で返す', async () => {
    const fetchMock = vi.fn(async () =>
      json({
        state: 'transferred',
        instance_id: INSTANCE_ID,
        owner_type: 'SYSTEM_SHOP',
        owner_account_id: null,
        instance_state: 'SYSTEM_STOCK',
        version: 2,
        event_id: 9,
      }),
    );
    const store = new SupabaseOwnershipBpLedgerStore(credential, { fetch: fetchMock });

    await expect(store.transferCardInstance(transferInput())).resolves.toEqual({
      outcome: 'transferred',
      instanceId: INSTANCE_ID,
      ownerType: 'SYSTEM_SHOP',
      ownerAccountId: null,
      instanceState: 'SYSTEM_STOCK',
      version: 2,
      eventId: 9,
    });

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({
      p_expected_owner_account_id: ACCOUNT_ID,
      p_to_owner_account_id: null,
    });
  });

  it('transferCardInstanceのstate_mismatchはeventIdなしで型を保つ', async () => {
    const fetchMock = vi.fn(async () =>
      json({
        state: 'state_mismatch',
        instance_id: INSTANCE_ID,
        owner_type: 'ACCOUNT',
        owner_account_id: ACCOUNT_ID,
        instance_state: 'MATCH_LOCKED',
        version: 3,
      }),
    );
    const store = new SupabaseOwnershipBpLedgerStore(credential, { fetch: fetchMock });

    const result = await store.transferCardInstance(transferInput());
    expect(result.outcome).toBe('state_mismatch');
    expect('eventId' in result).toBe(false);
  });

  it('transferCardInstanceは向き先owner_typeとaccount_idの不一致を拒否する', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'transferred' }));
    const store = new SupabaseOwnershipBpLedgerStore(credential, { fetch: fetchMock });

    await expect(
      store.transferCardInstance(transferInput({ toOwnerType: 'ACCOUNT', toOwnerAccountId: null })),
    ).rejects.toThrow(OwnershipBpLedgerError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('recordBpTransactionがrecorded結果を返す', async () => {
    const fetchMock = vi.fn(async () =>
      json({ state: 'recorded', transaction_id: 42, balance_after: 118 }),
    );
    const store = new SupabaseOwnershipBpLedgerStore(credential, { fetch: fetchMock });

    await expect(store.recordBpTransaction(bpInput())).resolves.toEqual({
      outcome: 'recorded',
      transactionId: 42,
      balanceAfter: 118,
    });
  });

  it('recordBpTransactionのinsufficient_balanceはtransactionIdなしで残高だけ返す', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'insufficient_balance', balance: 30 }));
    const store = new SupabaseOwnershipBpLedgerStore(credential, { fetch: fetchMock });

    await expect(store.recordBpTransaction(bpInput({ delta: -150 }))).resolves.toEqual({
      outcome: 'insufficient_balance',
      balance: 30,
    });
  });

  it('recordBpTransactionはdelta=0を送らずRPC呼出前に拒否する', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'recorded' }));
    const store = new SupabaseOwnershipBpLedgerStore(credential, { fetch: fetchMock });

    await expect(store.recordBpTransaction(bpInput({ delta: 0 }))).rejects.toThrow(
      OwnershipBpLedgerError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('idempotency_keyの形式違反をRPC呼出前に拒否する', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'recorded' }));
    const store = new SupabaseOwnershipBpLedgerStore(credential, { fetch: fetchMock });

    await expect(
      store.recordBpTransaction(bpInput({ idempotencyKey: 'has spaces' })),
    ).rejects.toThrow(OwnershipBpLedgerError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('RPCが4xx/5xxを返すとUNAVAILABLEとして扱う', async () => {
    const fetchMock = vi.fn(async () => json({ message: 'CARD_INSTANCE_ISSUE_CONFLICT' }, 400));
    const store = new SupabaseOwnershipBpLedgerStore(credential, { fetch: fetchMock });

    await expect(store.issueCardInstance(issueInput())).rejects.toMatchObject({
      code: 'OWNERSHIP_BP_LEDGER_UNAVAILABLE',
    });
  });

  it('不正なsecret key形式でconstructorがconfig invalidを投げる', () => {
    expect(
      () => new SupabaseOwnershipBpLedgerStore({ ...credential, secretKey: 'not-a-secret' }),
    ).toThrow(OwnershipBpLedgerError);
  });

  it('claimFreeStarterがclaimed結果をRPC引数含め型で返す', async () => {
    const fetchMock = vi.fn(async () =>
      json({
        state: 'claimed',
        starter_id: 'STARTER_SLASH',
        starter_version: 1,
        reference_id: `starter-free-${ACCOUNT_ID}`,
      }),
    );
    const store = new SupabaseOwnershipBpLedgerStore(credential, { fetch: fetchMock });

    await expect(store.claimFreeStarter(claimInput())).resolves.toEqual({
      outcome: 'claimed',
      starterId: 'STARTER_SLASH',
      starterVersion: 1,
      referenceId: `starter-free-${ACCOUNT_ID}`,
    });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:54321/rest/v1/rpc/claim_free_starter');
    expect(JSON.parse(String(init.body))).toEqual({
      p_account_id: ACCOUNT_ID,
      p_starter_id: 'STARTER_SLASH',
      p_starter_version: 1,
      p_reference_id: `starter-free-${ACCOUNT_ID}`,
    });
  });

  it('claimFreeStarterのalready_claimedは既存claimのstarterIdを返す', async () => {
    const fetchMock = vi.fn(async () =>
      json({
        state: 'already_claimed',
        starter_id: 'STARTER_CHOIR',
        starter_version: 1,
        reference_id: `starter-free-${ACCOUNT_ID}`,
      }),
    );
    const store = new SupabaseOwnershipBpLedgerStore(credential, { fetch: fetchMock });

    await expect(
      store.claimFreeStarter(claimInput({ starterId: 'STARTER_SLASH' })),
    ).resolves.toEqual({
      outcome: 'already_claimed',
      starterId: 'STARTER_CHOIR',
      starterVersion: 1,
      referenceId: `starter-free-${ACCOUNT_ID}`,
    });
  });

  it('claimFreeStarterはstarterVersionが正の整数でないとRPC呼出前に拒否する', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'claimed' }));
    const store = new SupabaseOwnershipBpLedgerStore(credential, { fetch: fetchMock });

    await expect(store.claimFreeStarter(claimInput({ starterVersion: 0 }))).rejects.toThrow(
      OwnershipBpLedgerError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('claimFreeStarterは未知のstateをRESPONSE_INVALIDとして拒否する', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'unexpected' }));
    const store = new SupabaseOwnershipBpLedgerStore(credential, { fetch: fetchMock });

    await expect(store.claimFreeStarter(claimInput())).rejects.toMatchObject({
      code: 'OWNERSHIP_BP_LEDGER_RESPONSE_INVALID',
    });
  });
});
