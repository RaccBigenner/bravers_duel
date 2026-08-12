/**
 * OLG-201: card instance発行/lock — match lock対象を決める決定論ロジック(DB非依存)。
 * 仕様: docs/ONLINE_IMPLEMENTATION_BACKLOG.md 6章「OLG-201 card instance発行/lock」
 * （issueCardInstance/transferCardInstanceはOLG-200(server/src/ledger/ownershipBpLedgerStore.ts)に
 * 実装済み。残作業は「match lock⇔MatchDO配線」）。
 *
 * PvP対戦で使うデッキ(DeckList、printingIdの配列)は所持card_instanceの実体を直接指さないため、
 * 対戦開始時に「どのinstance_idをMATCH_LOCKEDへ遷移させるか」を決める必要がある。ここでは
 * OLG-502(reportEvidenceSnapshot等)と同じ「DB配線より先に決定論ロジックだけ切り出す」パターンで、
 * 所持instance一覧(AVAILABLE以外も含めてよい、この関数がAVAILABLEだけを候補にする)とデッキから
 * lock対象のinstanceIdを一意に決める純粋関数だけを提供する。
 * 実際のDB上のstate遷移(server/src/ledger/ownershipBpLedgerStore.ts transferCardInstance呼び出し)と
 * MatchDO(startPvpBattle/終端処理)への配線は次の増分で行う。
 */

/** lockの候補にできるcard_instance.state。この状態以外(MATCH_LOCKED/TRADE_ESCROW/FROZEN等)は候補から除く。 */
const LOCKABLE_INSTANCE_STATE = 'AVAILABLE';

export interface OwnedCardInstanceSummary {
  instanceId: string;
  printingId: string;
  /** card_instance.state。'AVAILABLE'以外は候補から除外される。 */
  state: string;
}

export interface MatchDeckPrintingIds {
  characterIds: string[];
  cardIds: string[];
}

export interface MatchCardInstanceLockPlan {
  outcome: 'ok';
  /** lock対象instanceIdの一覧(instanceId昇順、決定論)。デッキ枚数分ちょうど含む。 */
  instanceIds: string[];
}

export interface MatchCardInstanceLockShortfall {
  outcome: 'insufficient_instances';
  /** 不足しているprintingIdごとの詳細(必要枚数・AVAILABLEな所持枚数)。 */
  shortfalls: MatchCardInstanceShortfallDetail[];
}

export interface MatchCardInstanceShortfallDetail {
  printingId: string;
  required: number;
  available: number;
}

export type MatchCardInstanceLockResult = MatchCardInstanceLockPlan | MatchCardInstanceLockShortfall;

/**
 * デッキ(printingIdの配列)と所持instance一覧から、lockするinstanceIdを決める。
 * - 候補はstate==='AVAILABLE'のinstanceのみ(他プレイヤーとの並行対戦やTRADE_ESCROW中の個体は選ばない)。
 * - 同一printingIdに複数のAVAILABLE個体がある場合はinstanceId昇順で先着順に選ぶ(呼び出し順序に
 *   依存しない決定論的選択。所持一覧の並び順が変わっても同じ結果になる)。
 * - 必要枚数に対してAVAILABLE個体が足りないprintingIdが1つでもあれば、部分lockはせず
 *   fail closedで'insufficient_instances'を返す(呼び出し側はlockを一切適用しないこと)。
 */
export function planMatchCardInstanceLock(
  deck: MatchDeckPrintingIds,
  ownedInstances: OwnedCardInstanceSummary[],
): MatchCardInstanceLockResult {
  const required = countPrintingIds([...deck.characterIds, ...deck.cardIds]);

  const candidatesByPrinting = new Map<string, string[]>();
  for (const instance of ownedInstances) {
    if (instance.state !== LOCKABLE_INSTANCE_STATE) continue;
    const list = candidatesByPrinting.get(instance.printingId);
    if (list) {
      list.push(instance.instanceId);
    } else {
      candidatesByPrinting.set(instance.printingId, [instance.instanceId]);
    }
  }
  for (const list of candidatesByPrinting.values()) {
    list.sort();
  }

  const shortfalls: MatchCardInstanceShortfallDetail[] = [];
  const chosen: string[] = [];
  for (const [printingId, requiredCount] of required) {
    const candidates = candidatesByPrinting.get(printingId) ?? [];
    if (candidates.length < requiredCount) {
      shortfalls.push({ printingId, required: requiredCount, available: candidates.length });
      continue;
    }
    chosen.push(...candidates.slice(0, requiredCount));
  }

  if (shortfalls.length > 0) {
    return { outcome: 'insufficient_instances', shortfalls: sortShortfalls(shortfalls) };
  }
  return { outcome: 'ok', instanceIds: chosen.sort() };
}

function countPrintingIds(printingIds: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const printingId of printingIds) {
    counts.set(printingId, (counts.get(printingId) ?? 0) + 1);
  }
  return counts;
}

function sortShortfalls(
  shortfalls: MatchCardInstanceShortfallDetail[],
): MatchCardInstanceShortfallDetail[] {
  return [...shortfalls].sort((a, b) => (a.printingId < b.printingId ? -1 : a.printingId > b.printingId ? 1 : 0));
}
