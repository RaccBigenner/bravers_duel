/**
 * ブースターパック(5枚, 150 BP)の排出テーブルと天井(pity) state machine — OLG-204
 *
 * 仕様: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 6.4「ブースターパック」
 * - 5枚構成: C/UC枠×3、UC以上枠×1、R以上枠×1
 * - 排出テーブルは版付きの`pack_definition`として管理する（コードへ無版で埋め込まない）。
 *   公開済みの版は書き換えず、内容を変える場合は`PACK_DEFINITION_VERSION`を上げる（formats.tsと同じ扱い）
 * - 天井: 購入前counterが版付き閾値(`PACK_PITY_THRESHOLD`=10)に達したら`PITY`分布を使う。
 *   `NORMAL`でSR以上が自然に出た場合、または`PITY`が確定した場合にcounterをresetする
 * - `NORMAL`の条件付き期待清算額は45〜55 BPを目標帯、60 BPをhard cap。`PITY`単体にも同じhard cap。
 *   counter 0からresetまでの1cycleの期待清算総額÷期待購入pack数も60 BP以下にする
 *   （`expectedPackPayoutBp`/`expectedPackCycleEconomics`が自動検査用）
 * - 抽選はサーバーのCSPRNGで行う。ここではCSPRNGそのものは持たず、呼び出し側が
 *   `Rng`(engine/src/rng.ts)を注入する。本番はCSPRNGシードのmulberry32、
 *   テストは固定シードで決定論を確認する
 *
 * ここは所持/BP台帳(OLG-200)・HTTP/DBには触れない。「今の天井counterと乱数」を渡されて
 * 「何が出たか、次のcounterはいくつか」だけを返す純粋関数。台帳への反映・冪等化・
 * card_instance発行は呼び出し側(server)の仕事。
 */
import { ALL_CARDS } from './cards';
import { pickOne, type Rng } from './rng';
import { RARITIES, type PrintingId, type Rarity } from './types';

export const PACK_DEFINITION_ID = 'BOOSTER_V1';
export const PACK_DEFINITION_VERSION = 1;
/** ブースター5枚の価格(BP) — 仕様6.2 */
export const PACK_PRICE_BP = 150;
/** 追加スターター(2個目以降)の価格(BP) — 仕様6.2/6.3 */
export const STARTER_PURCHASE_PRICE_BP = 1200;
export const PACK_SLOT_COUNT = 5;
/** この回数まで自然にSR以上が出なければ、次のpackを強制PITYにする */
export const PACK_PITY_THRESHOLD = 10;

export type PackDrawStateName = 'NORMAL' | 'PITY';
export const PACK_DRAW_STATES: readonly PackDrawStateName[] = ['NORMAL', 'PITY'];

/** NPC固定買取価格(BP)。OLG-209決定値（docs 6.4の期待清算額検査で使う基準） */
export const NPC_BUYBACK_PRICE_BP: Readonly<Record<Rarity, number>> = Object.freeze({
  C: 4,
  UC: 8,
  R: 14,
  SR: 28,
  SSR: 50,
  USR: 80,
  LSR: 110,
});

const SR_RANK = RARITIES.indexOf('SR');

/** そのレアリティが「SR以上」か */
export function isSrOrAbove(rarity: Rarity): boolean {
  return RARITIES.indexOf(rarity) >= SR_RANK;
}

interface RarityWeight {
  rarity: Rarity;
  /** 千分率の重み。1枠1state内で合計1000にする */
  weight: number;
}
type RarityDistribution = readonly RarityWeight[];

interface PackSlotDefinition {
  /** UI表示・ログ用のスロット識別子 */
  slotKey: string;
  distributions: Readonly<Record<PackDrawStateName, RarityDistribution>>;
}

const WEIGHT_TOTAL = 1000;

function distribution(entries: RarityDistribution): RarityDistribution {
  const total = entries.reduce((sum, entry) => sum + entry.weight, 0);
  if (total !== WEIGHT_TOTAL) {
    throw new Error(`排出テーブルの重み合計が${WEIGHT_TOTAL}ではありません: ${total}`);
  }
  return entries;
}

// C/UC枠(×3): stateで変えない。天井の保証はUC以上枠/R以上枠だけが担う
const COMMON_SLOT_DISTRIBUTION = distribution([
  { rarity: 'C', weight: 700 },
  { rarity: 'UC', weight: 300 },
]);

// UC以上枠(×1): stateで変えない
const UNCOMMON_PLUS_SLOT_DISTRIBUTION = distribution([
  { rarity: 'UC', weight: 550 },
  { rarity: 'R', weight: 300 },
  { rarity: 'SR', weight: 100 },
  { rarity: 'SSR', weight: 40 },
  { rarity: 'USR', weight: 9 },
  { rarity: 'LSR', weight: 1 },
]);

// R以上枠(×1): PITYではSR未満を一切出さず、SR以上を確定させる
const RARE_PLUS_SLOT_NORMAL = distribution([
  { rarity: 'R', weight: 600 },
  { rarity: 'SR', weight: 270 },
  { rarity: 'SSR', weight: 90 },
  { rarity: 'USR', weight: 30 },
  { rarity: 'LSR', weight: 10 },
]);
const RARE_PLUS_SLOT_PITY = distribution([
  { rarity: 'SR', weight: 950 },
  { rarity: 'SSR', weight: 35 },
  { rarity: 'USR', weight: 10 },
  { rarity: 'LSR', weight: 5 },
]);

const SLOT_DEFS: readonly PackSlotDefinition[] = [
  { slotKey: 'common_1', distributions: { NORMAL: COMMON_SLOT_DISTRIBUTION, PITY: COMMON_SLOT_DISTRIBUTION } },
  { slotKey: 'common_2', distributions: { NORMAL: COMMON_SLOT_DISTRIBUTION, PITY: COMMON_SLOT_DISTRIBUTION } },
  { slotKey: 'common_3', distributions: { NORMAL: COMMON_SLOT_DISTRIBUTION, PITY: COMMON_SLOT_DISTRIBUTION } },
  {
    slotKey: 'uncommon_plus',
    distributions: {
      NORMAL: UNCOMMON_PLUS_SLOT_DISTRIBUTION,
      PITY: UNCOMMON_PLUS_SLOT_DISTRIBUTION,
    },
  },
  { slotKey: 'rare_plus', distributions: { NORMAL: RARE_PLUS_SLOT_NORMAL, PITY: RARE_PLUS_SLOT_PITY } },
];

if (SLOT_DEFS.length !== PACK_SLOT_COUNT) {
  throw new Error(`SLOT_DEFSは${PACK_SLOT_COUNT}枠のはずです: ${SLOT_DEFS.length}`);
}

/** レアリティ→そのレアリティの公開printingId一覧。空プールは排出できないため後段で検査する */
const PRINTING_IDS_BY_RARITY: Readonly<Record<Rarity, PrintingId[]>> = Object.freeze(
  Object.fromEntries(
    RARITIES.map((rarity) => [rarity, ALL_CARDS.filter((card) => card.rarity === rarity).map((card) => card.printingId)]),
  ) as Record<Rarity, PrintingId[]>,
);

function pickRarity(rng: Rng, dist: RarityDistribution): Rarity {
  const roll = Math.floor(rng() * WEIGHT_TOTAL);
  let cursor = 0;
  for (const entry of dist) {
    cursor += entry.weight;
    if (roll < cursor) return entry.rarity;
  }
  // 浮動小数の丸めで最後まで届かなかった場合は最後の枠に倒す(棄権させない)
  return dist[dist.length - 1]!.rarity;
}

function pickPrintingId(rng: Rng, rarity: Rarity): PrintingId {
  const pool = PRINTING_IDS_BY_RARITY[rarity];
  if (pool.length === 0) {
    throw new Error(`レアリティ${rarity}の公開カードが0枚のため排出できません`);
  }
  return pickOne(pool, rng);
}

/** 購入前counterから、今回引くstateを決める(閾値到達で強制PITY) */
export function pityStateFor(pityCounterBefore: number, pityThreshold: number = PACK_PITY_THRESHOLD): PackDrawStateName {
  if (!Number.isInteger(pityCounterBefore) || pityCounterBefore < 0) {
    throw new Error(`pityCounterBeforeは0以上の整数にしてください: ${pityCounterBefore}`);
  }
  if (!Number.isInteger(pityThreshold) || pityThreshold < 1) {
    throw new Error(`pityThresholdは1以上の整数にしてください: ${pityThreshold}`);
  }
  return pityCounterBefore >= pityThreshold - 1 ? 'PITY' : 'NORMAL';
}

export interface DrawnPackSlot {
  slotKey: string;
  rarity: Rarity;
  printingId: PrintingId;
}

export interface BoosterDrawResult {
  packDefinitionId: string;
  packDefinitionVersion: number;
  pityState: PackDrawStateName;
  pityCounterBefore: number;
  slots: DrawnPackSlot[];
  /** SR以上が1枚でも出ればreset(0)、出なければ+1 */
  pityCounterAfter: number;
}

/**
 * 1パック(5枚)を引く。同じrngとpityCounterBeforeからは常に同じ結果になる純粋関数。
 * 実際の乱数消費順はSLOT_DEFSの並び(common×3→uncommon_plus→rare_plus)で固定する。
 */
export function drawBoosterPack(
  rng: Rng,
  pityCounterBefore: number,
  pityThreshold: number = PACK_PITY_THRESHOLD,
): BoosterDrawResult {
  const state = pityStateFor(pityCounterBefore, pityThreshold);
  const slots = SLOT_DEFS.map((def) => {
    const rarity = pickRarity(rng, def.distributions[state]);
    return { slotKey: def.slotKey, rarity, printingId: pickPrintingId(rng, rarity) };
  });
  const hitSrOrAbove = slots.some((slot) => isSrOrAbove(slot.rarity));
  return {
    packDefinitionId: PACK_DEFINITION_ID,
    packDefinitionVersion: PACK_DEFINITION_VERSION,
    pityState: state,
    pityCounterBefore,
    slots,
    pityCounterAfter: hitSrOrAbove ? 0 : pityCounterBefore + 1,
  };
}

/** そのstateの条件付き期待清算額(BP)。NPC買取価格×出現確率の総和 */
export function expectedPackPayoutBp(state: PackDrawStateName): number {
  return SLOT_DEFS.reduce((sum, def) => {
    const dist = def.distributions[state];
    const slotExpectation = dist.reduce(
      (acc, entry) => acc + (entry.weight / WEIGHT_TOTAL) * NPC_BUYBACK_PRICE_BP[entry.rarity],
      0,
    );
    return sum + slotExpectation;
  }, 0);
}

/** そのstateでSR以上が1枚も出ない確率(天井counterの遷移確率計算に使う) */
function noSrOrAboveProbability(state: PackDrawStateName): number {
  return SLOT_DEFS.reduce((product, def) => {
    const dist = def.distributions[state];
    const slotSrOrAboveWeight = dist
      .filter((entry) => isSrOrAbove(entry.rarity))
      .reduce((sum, entry) => sum + entry.weight, 0);
    return product * (1 - slotSrOrAboveWeight / WEIGHT_TOTAL);
  }, 1);
}

export interface PackCycleEconomics {
  /** counter 0からreset(SR以上確定)までの期待購入pack数 */
  expectedPacksPerCycle: number;
  /** その1cycleで期待される清算総額(BP) */
  expectedPayoutBpPerCycle: number;
  /** 1pack平均の期待清算額(BP) = expectedPayoutBpPerCycle / expectedPacksPerCycle */
  expectedPayoutBpPerPack: number;
}

/**
 * counter 0から「SR以上が出てresetされる」までを1cycleとして、期待購入pack数と
 * 期待清算総額を計算する(OLG-208の自動検査が使う)。厳密な有限state machine
 * (counter 0..threshold-1がNORMAL、threshold-1に達した回はPITYで必ずreset)から
 * 直接計算する。乱数シミュレーションではなく確率の閉じた式を使うため毎回同じ値になる。
 */
export function expectedPackCycleEconomics(
  pityThreshold: number = PACK_PITY_THRESHOLD,
): PackCycleEconomics {
  if (!Number.isInteger(pityThreshold) || pityThreshold < 1) {
    throw new Error(`pityThresholdは1以上の整数にしてください: ${pityThreshold}`);
  }
  const normalPayout = expectedPackPayoutBp('NORMAL');
  const pityPayout = expectedPackPayoutBp('PITY');
  const missProbability = noSrOrAboveProbability('NORMAL');

  let expectedPacks = 0;
  let expectedPayout = 0;
  let survivalProbability = 1; // ここまでresetが起きていない確率
  for (let counter = 0; counter < pityThreshold; counter += 1) {
    const isForcedPity = counter === pityThreshold - 1;
    expectedPacks += survivalProbability;
    expectedPayout += survivalProbability * (isForcedPity ? pityPayout : normalPayout);
    if (!isForcedPity) {
      survivalProbability *= missProbability;
    }
  }
  return {
    expectedPacksPerCycle: expectedPacks,
    expectedPayoutBpPerCycle: expectedPayout,
    expectedPayoutBpPerPack: expectedPayout / expectedPacks,
  };
}
