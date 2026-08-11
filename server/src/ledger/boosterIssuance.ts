/**
 * OLG-204: ブースター開封(5枚, 150 BP)。
 *
 * 排出テーブル・天井(pity) state machineはengine/src/boosterPack.ts(版付きpack_definition)の
 * 純粋関数`drawBoosterPack`が持つ。ここはCSPRNGを用意し、OLG-200のBP台帳と
 * pack_pity_counter/pack_order(OLG-204migration)を組み合わせて、抽選・課金・card_instance発行を
 * 「同じIdempotency-Keyの再送では絶対にやり直さない」形で確定させる。
 *
 * 手順(すべて呼び出し側のIdempotency-Keyから導いた同じreferenceIdで束縛する):
 * 1. recordBpTransactionでBPを先に引き落とす。残高不足ならここで終わり(天井counterに触れない)
 * 2. reservePackOrderで今の天井counterからNORMAL/PITYを固定する(まだ何が出るかは決めない)
 * 3. drawBoosterPack(CSPRNG, pityCounterBefore)で実際に引く
 * 4. finalizePackOrderで結果と次のcounterを確定する(reserve時点のcounterからのcompare-and-set)。
 *    他の注文が間に割り込んでcounterを進めていた場合はstale_pity_stateが返るので、
 *    reserveからやり直す(有限回数まで)
 * 5. 確定した5枚をissueCardInstanceで発行する(instance_idはslot位置から決定的に導くので、
 *    このstep自体も再送安全)
 */
import {
  PACK_DEFINITION_ID,
  PACK_DEFINITION_VERSION,
  PACK_PITY_THRESHOLD,
  PACK_PRICE_BP,
  drawBoosterPack,
  type BoosterDrawResult,
  type Rng,
} from '../battle/engineBattleAdapter';
import { deterministicCardInstanceId } from './deterministicCardInstanceId';
import type { OwnershipBpLedgerStore } from './ownershipBpLedgerStore';

/** reserve→draw→finalizeがstale_pity_stateで競合し続けた場合に諦めるまでの試行回数 */
const MAX_FINALIZE_ATTEMPTS = 5;

export type OpenBoosterOutcome =
  | {
      outcome: 'opened';
      pityState: 'NORMAL' | 'PITY';
      printingIds: string[];
      instanceIds: string[];
      balanceAfter: number;
    }
  | { outcome: 'insufficient_balance'; balance: number };

export type OpenBoosterErrorCode = 'BOOSTER_ORDER_CONTENDED';

export class OpenBoosterError extends Error {
  constructor(public readonly code: OpenBoosterErrorCode) {
    super(code);
    this.name = 'OpenBoosterError';
  }
}

export interface OpenBoosterInput {
  accountId: string;
  /** クライアントが発行する再送識別子(HTTPのIdempotency-Keyヘッダー由来) */
  idempotencyKey: string;
}

/** 同じaccountの同じIdempotency-Keyは同じ注文へ、別accountの同じキーとは衝突させない */
export function boosterOrderReferenceId(accountId: string, idempotencyKey: string): string {
  return `${accountId}-${idempotencyKey}`;
}

function defaultRng(): Rng {
  return () => {
    const buffer = new Uint32Array(1);
    crypto.getRandomValues(buffer);
    return buffer[0] / 4294967296;
  };
}

export async function openBooster(
  store: OwnershipBpLedgerStore,
  input: OpenBoosterInput,
  dependencies: { rng?: () => Rng } = {},
): Promise<OpenBoosterOutcome> {
  const referenceId = boosterOrderReferenceId(input.accountId, input.idempotencyKey);
  const createRng = dependencies.rng ?? defaultRng;

  const charge = await store.recordBpTransaction({
    accountId: input.accountId,
    delta: -PACK_PRICE_BP,
    reason: 'BOOSTER_PURCHASE',
    referenceType: 'BOOSTER_ORDER',
    referenceId,
    idempotencyKey: referenceId,
  });
  if (charge.outcome === 'insufficient_balance') {
    return { outcome: 'insufficient_balance', balance: charge.balance };
  }

  let pityState: 'NORMAL' | 'PITY' | undefined;
  let printingIds: string[] | undefined;

  for (let attempt = 0; attempt < MAX_FINALIZE_ATTEMPTS && !printingIds; attempt += 1) {
    const reservation = await store.reservePackOrder({
      accountId: input.accountId,
      idempotencyKey: referenceId,
      referenceId,
      packDefinitionId: PACK_DEFINITION_ID,
      packDefinitionVersion: PACK_DEFINITION_VERSION,
      pityThreshold: PACK_PITY_THRESHOLD,
    });

    if (reservation.outcome === 'replay') {
      pityState = reservation.pityState;
      printingIds = reservation.drawnPrintingIds;
      break;
    }

    const draw: BoosterDrawResult = drawBoosterPack(createRng(), reservation.pityCounterBefore);
    const finalized = await store.finalizePackOrder({
      accountId: input.accountId,
      referenceId,
      drawnPrintingIds: draw.slots.map((slot) => slot.printingId),
      pityCounterAfter: draw.pityCounterAfter,
    });

    if (finalized.outcome === 'stale_pity_state') {
      continue; // 別の注文がcounterを進めた。reserveからやり直す
    }
    pityState = finalized.pityState;
    printingIds = finalized.drawnPrintingIds;
  }

  if (!printingIds || !pityState) {
    throw new OpenBoosterError('BOOSTER_ORDER_CONTENDED');
  }

  const instanceIds: string[] = [];
  for (let slotIndex = 0; slotIndex < printingIds.length; slotIndex += 1) {
    const printingId = printingIds[slotIndex]!;
    const instanceId = await deterministicCardInstanceId(
      input.accountId,
      referenceId,
      'slot',
      String(slotIndex),
      printingId,
    );
    const issued = await store.issueCardInstance({
      instanceId,
      printingId,
      ownerType: 'ACCOUNT',
      ownerAccountId: input.accountId,
      state: 'AVAILABLE',
      finish: 'STANDARD',
      obtainedVia: 'BOOSTER_PURCHASE',
      obtainedReferenceId: referenceId,
      actorType: 'SYSTEM',
      reason: 'BOOSTER_PURCHASE_GRANT',
      referenceType: 'BOOSTER_ORDER',
      referenceId,
    });
    instanceIds.push(issued.instanceId);
  }

  return {
    outcome: 'opened',
    pityState,
    printingIds,
    instanceIds,
    balanceAfter: charge.balanceAfter,
  };
}
