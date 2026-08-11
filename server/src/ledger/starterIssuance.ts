/**
 * OLG-202: 初回無償starterの発行。
 *
 * 中身はengine/src/starters.tsのstarterContents()から取り(server/src/battle/engineBattleAdapter.ts
 * 経由。@bravers/engineの直接importはそこからしか許されない)、OLG-200のclaimFreeStarter/
 * issueCardInstanceを組み合わせて1アカウントにつき1回だけ配る。
 *
 * card_instanceの実体生成そのものはissue_card_instanceの冪等性に任せる。instance_idは
 * account×starter×printingId×出現順から決定的に導くため、途中で処理が落ちて再実行しても
 * 同じ個体に収束し、二重発行にはならない(OLG-205 order再送/開封復帰の土台)。
 *
 * onboarding_bound(初回無償starterの個体は売却不可、OLG-208)は専用列を持たず、
 * card_instance.obtained_via = 'STARTER_FREE' を判定に使う。
 */
import {
  releasedStarters,
  starterContents,
  type StarterDefinition,
} from '../battle/engineBattleAdapter';
import { deterministicCardInstanceId } from './deterministicCardInstanceId';
import type { OwnershipBpLedgerStore } from './ownershipBpLedgerStore';

export type IssueFreeStarterOutcome =
  | { outcome: 'issued'; starterId: string; instanceIds: string[] }
  | { outcome: 'already_claimed'; claimedStarterId: string };

export type IssueFreeStarterErrorCode = 'STARTER_NOT_FOUND' | 'STARTER_NOT_RELEASED';

export class IssueFreeStarterError extends Error {
  constructor(public readonly code: IssueFreeStarterErrorCode) {
    super(code);
    this.name = 'IssueFreeStarterError';
  }
}

export interface IssueFreeStarterInput {
  accountId: string;
  starterId: string;
  /** テスト/採決前検証向けの差し替え。省略時はreleasedStarters()(社長採決済みのものだけ)を使う */
  catalog?: StarterDefinition[];
}

/** 1アカウント1回のstarter請求をこの1本のreferenceへ収束させる。starter選択をやり直しても同じ */
function freeStarterReferenceId(accountId: string): string {
  return `starter-free-${accountId}`;
}

export async function issueFreeStarter(
  store: OwnershipBpLedgerStore,
  input: IssueFreeStarterInput,
): Promise<IssueFreeStarterOutcome> {
  const catalog = input.catalog ?? releasedStarters();
  const starter = catalog.find((candidate) => candidate.starterId === input.starterId);
  if (!starter) throw new IssueFreeStarterError('STARTER_NOT_FOUND');
  if (starter.status !== 'released') throw new IssueFreeStarterError('STARTER_NOT_RELEASED');

  const referenceId = freeStarterReferenceId(input.accountId);
  const claim = await store.claimFreeStarter({
    accountId: input.accountId,
    starterId: starter.starterId,
    starterVersion: starter.version,
    referenceId,
  });

  if (claim.outcome === 'already_claimed') {
    return { outcome: 'already_claimed', claimedStarterId: claim.starterId };
  }

  const instanceIds: string[] = [];
  for (const entry of starterContents(starter)) {
    for (let occurrence = 0; occurrence < entry.count; occurrence += 1) {
      const instanceId = await deterministicCardInstanceId(
        input.accountId,
        starter.starterId,
        String(starter.version),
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
        obtainedVia: 'STARTER_FREE',
        obtainedReferenceId: referenceId,
        actorType: 'SYSTEM',
        reason: 'STARTER_FREE_GRANT',
        referenceType: 'STARTER_ORDER',
        referenceId,
      });
      instanceIds.push(issued.instanceId);
    }
  }

  return { outcome: 'issued', starterId: starter.starterId, instanceIds };
}
