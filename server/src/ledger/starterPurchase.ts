/**
 * OLG-203: 追加starter購入(1200 BP)。
 *
 * 初回無償(OLG-202/starterIssuance.ts)と違い、1アカウントは何回でも購入できる。中身は同じ
 * engine/src/starters.tsのstarterContents()から取り、OLG-200のrecordBpTransaction/issueCardInstanceを
 * 組み合わせて発行する。onboarding_bound(obtained_via = 'STARTER_FREE')は付けず、
 * 'STARTER_PURCHASE'として売却/交換可能な個体にする(OLG-208以降が判定に使う)。
 *
 * 冪等性: 呼び出し側(HTTP層)が発行するIdempotency-KeyをaccountIdで束縛したreferenceIdへ収束させる。
 * 同じキーの再送は同じBP引落し・同じcard_instanceへ収束し、二重購入にならない
 * (instance_idはaccount×referenceId×printingId×出現順から決定的に導く。deterministicCardInstanceId.ts)。
 * BPが足りない場合はcard_instanceを一切発行せず、insufficient_balanceを返す。
 */
import {
  STARTER_PURCHASE_PRICE_BP,
  releasedStarters,
  starterContents,
  type StarterDefinition,
} from '../battle/engineBattleAdapter';
import { deterministicCardInstanceId } from './deterministicCardInstanceId';
import type { OwnershipBpLedgerStore } from './ownershipBpLedgerStore';

export type PurchaseStarterOutcome =
  | { outcome: 'purchased'; starterId: string; instanceIds: string[]; balanceAfter: number }
  | { outcome: 'insufficient_balance'; balance: number };

export type PurchaseStarterErrorCode = 'STARTER_NOT_FOUND' | 'STARTER_NOT_RELEASED';

export class PurchaseStarterError extends Error {
  constructor(public readonly code: PurchaseStarterErrorCode) {
    super(code);
    this.name = 'PurchaseStarterError';
  }
}

export interface PurchaseStarterInput {
  accountId: string;
  starterId: string;
  /** クライアントが発行する再送識別子(HTTPのIdempotency-Keyヘッダー由来) */
  idempotencyKey: string;
  /** テスト/採決前検証向けの差し替え。省略時はreleasedStarters()(社長採決済みのものだけ)を使う */
  catalog?: StarterDefinition[];
}

/** 同じaccountの同じIdempotency-Keyは同じ注文へ、別accountの同じキーとは衝突させない */
export function starterOrderReferenceId(accountId: string, idempotencyKey: string): string {
  return `${accountId}-${idempotencyKey}`;
}

export async function purchaseStarter(
  store: OwnershipBpLedgerStore,
  input: PurchaseStarterInput,
): Promise<PurchaseStarterOutcome> {
  const catalog = input.catalog ?? releasedStarters();
  const starter = catalog.find((candidate) => candidate.starterId === input.starterId);
  if (!starter) throw new PurchaseStarterError('STARTER_NOT_FOUND');
  if (starter.status !== 'released') throw new PurchaseStarterError('STARTER_NOT_RELEASED');

  const referenceId = starterOrderReferenceId(input.accountId, input.idempotencyKey);
  const charge = await store.recordBpTransaction({
    accountId: input.accountId,
    delta: -STARTER_PURCHASE_PRICE_BP,
    reason: 'STARTER_PURCHASE',
    referenceType: 'STARTER_ORDER',
    referenceId,
    idempotencyKey: referenceId,
  });
  if (charge.outcome === 'insufficient_balance') {
    return { outcome: 'insufficient_balance', balance: charge.balance };
  }

  const instanceIds: string[] = [];
  for (const entry of starterContents(starter)) {
    for (let occurrence = 0; occurrence < entry.count; occurrence += 1) {
      const instanceId = await deterministicCardInstanceId(
        input.accountId,
        referenceId,
        entry.printingId,
        String(occurrence),
      );
      const issued = await store.issueCardInstance({
        instanceId,
        printingId: entry.printingId,
        ownerType: 'ACCOUNT',
        ownerAccountId: input.accountId,
        state: 'AVAILABLE',
        finish: 'STANDARD',
        obtainedVia: 'STARTER_PURCHASE',
        obtainedReferenceId: referenceId,
        actorType: 'SYSTEM',
        reason: 'STARTER_PURCHASE_GRANT',
        referenceType: 'STARTER_ORDER',
        referenceId,
      });
      instanceIds.push(issued.instanceId);
    }
  }

  return {
    outcome: 'purchased',
    starterId: starter.starterId,
    instanceIds,
    balanceAfter: charge.balanceAfter,
  };
}
