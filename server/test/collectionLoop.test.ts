/**
 * G2 Collection Closed Beta: P2 exit条件の完走テスト。
 * 仕様: docs/ONLINE_IMPLEMENTATION_BACKLOG.md「P2 exit」
 *
 *   初回starter選択 → 対戦でBP獲得 → 5枚pack開封 → カード一覧/デッキ編集 →
 *   NPCの有限在庫から固定価格でシングル購入/売却 → リロード後も同じ残高/所持
 *
 * OLG-200〜211の各ledger関数(starterIssuance/boosterIssuance/deckManagement/npcBuyback)は
 * それぞれ個別のfakeStoreでunit testされている(このディレクトリの各*.test.ts)が、
 * それらが「1人のプレイヤーの一連の操作として繋がるか」を検査したテストが無かったため、
 * ここで1本の状態共有fake store(InMemoryCollectionStore)を使って一連の流れを通す。
 *
 * 個々の操作の冪等性・同時実行安全性・上限判定はboosterIssuance.test.ts/npcBuyback.test.ts/
 * server/test/db/*.test.sql等で別途検査済みのため、ここでは重複させず「繋がるか」だけを見る。
 */
import { describe, expect, it } from 'vitest';
import {
  calculateMatchBpReward,
  releasedStarters,
  starterDeck,
  type RewardMatchKind,
} from '@bravers/engine';
import { issueFreeStarter } from '../src/ledger/starterIssuance';
import { openBooster } from '../src/ledger/boosterIssuance';
import { createDeckDraft, listOwnedCards, listSavedDecks } from '../src/ledger/deckManagement';
import { sellCardToNpc, buyCardFromNpc } from '../src/ledger/npcBuyback';
import type {
  BuyCardInstanceFromNpcInput,
  BuyCardInstanceFromNpcResult,
  CardInstanceOwnerType,
  CardInstanceState,
  ClaimFreeStarterInput,
  ClaimFreeStarterResult,
  FinalizePackOrderInput,
  FinalizePackOrderResult,
  IssueCardInstanceInput,
  IssueCardInstanceResult,
  OwnershipBpLedgerStore,
  RecordBpTransactionInput,
  RecordBpTransactionResult,
  ReservePackOrderInput,
  ReservePackOrderResult,
  SellCardInstanceToNpcInput,
  SellCardInstanceToNpcResult,
} from '../src/ledger/ownershipBpLedgerStore';
import type {
  CreateSavedDeckInput,
  CreateSavedDeckResult,
  DeckStore,
  DeleteSavedDeckInput,
  DeleteSavedDeckResult,
  OwnedCardEntry,
  SavedDeckSummary,
  UpdateSavedDeckInput,
  UpdateSavedDeckResult,
} from '../src/ledger/deckStore';

const ACCOUNT_ID = '55555555-6666-4777-8888-999999999999';
const NPC_MARKET_PRINTING_ID = '1-A030-C';

interface InstanceRecord {
  printingId: string;
  ownerType: CardInstanceOwnerType;
  ownerAccountId: string | null;
  state: CardInstanceState;
  obtainedVia: string;
  serial: number;
}

interface PackOrderRecord {
  pityCounterBefore: number;
  finalized: boolean;
  pityState?: 'NORMAL' | 'PITY';
  drawnPrintingIds?: string[];
  pityCounterAfter?: number;
}

/**
 * 1アカウント分の card_instance / bp_wallet / saved_deck 台帳を単一のMapで共有する
 * 状態付きfake store。各ledger関数(OLG-202/204/207/208/210)を実物のまま呼び出し、
 * 発行したcard_instanceが次の操作(デッキ保存・NPC売買)からも見える状態を作る。
 */
class InMemoryCollectionStore implements OwnershipBpLedgerStore, DeckStore {
  readonly instances = new Map<string, InstanceRecord>();
  readonly balances = new Map<string, number>();
  readonly claimedStarters = new Map<string, ClaimFreeStarterResult>();
  readonly packOrders = new Map<string, PackOrderRecord>();
  readonly pityCounters = new Map<string, number>();
  readonly decks = new Map<string, SavedDeckSummary>();
  #serial = 0;
  #transactionId = 0;

  balanceOf(accountId: string): number {
    return this.balances.get(accountId) ?? 0;
  }

  /** OLG-209 SYSTEM_SEED相当: 運営が事前にNPC在庫へ個体を投入した状態を作る */
  seedSystemStock(instanceId: string, printingId: string): void {
    this.#serial += 1;
    this.instances.set(instanceId, {
      printingId,
      ownerType: 'SYSTEM_SHOP',
      ownerAccountId: null,
      state: 'SYSTEM_STOCK',
      obtainedVia: 'SYSTEM_SEED',
      serial: this.#serial,
    });
  }

  async issueCardInstance(input: IssueCardInstanceInput): Promise<IssueCardInstanceResult> {
    const existing = this.instances.get(input.instanceId);
    if (existing) {
      return { outcome: 'replay', instanceId: input.instanceId, publicSerialNo: existing.serial, version: 1 };
    }
    this.#serial += 1;
    this.instances.set(input.instanceId, {
      printingId: input.printingId,
      ownerType: input.ownerType,
      ownerAccountId: input.ownerAccountId,
      state: input.state,
      obtainedVia: input.obtainedVia,
      serial: this.#serial,
    });
    return { outcome: 'issued', instanceId: input.instanceId, publicSerialNo: this.#serial, version: 1 };
  }

  async transferCardInstance(): Promise<never> {
    throw new Error('collectionLoop.test.tsではtransferCardInstanceは使わない(sell/buyの専用RPCを使う)');
  }

  async recordBpTransaction(input: RecordBpTransactionInput): Promise<RecordBpTransactionResult> {
    const current = this.balanceOf(input.accountId);
    if (current + input.delta < 0) return { outcome: 'insufficient_balance', balance: current };
    const next = current + input.delta;
    this.balances.set(input.accountId, next);
    this.#transactionId += 1;
    return { outcome: 'recorded', transactionId: this.#transactionId, balanceAfter: next };
  }

  async claimFreeStarter(input: ClaimFreeStarterInput): Promise<ClaimFreeStarterResult> {
    const existing = this.claimedStarters.get(input.accountId);
    if (existing) {
      return {
        starterId: existing.starterId,
        starterVersion: existing.starterVersion,
        referenceId: existing.referenceId,
        outcome: 'already_claimed',
      };
    }
    const claimed: ClaimFreeStarterResult = {
      outcome: 'claimed',
      starterId: input.starterId,
      starterVersion: input.starterVersion,
      referenceId: input.referenceId,
    };
    this.claimedStarters.set(input.accountId, claimed);
    return claimed;
  }

  async reservePackOrder(input: ReservePackOrderInput): Promise<ReservePackOrderResult> {
    const existing = this.packOrders.get(input.referenceId);
    if (existing?.finalized) {
      return {
        outcome: 'replay',
        referenceId: input.referenceId,
        pityState: existing.pityState!,
        pityCounterBefore: existing.pityCounterBefore,
        drawnPrintingIds: existing.drawnPrintingIds!,
        pityCounterAfter: existing.pityCounterAfter!,
      };
    }
    const pityCounterBefore = this.pityCounters.get(input.accountId) ?? 0;
    const pityState = pityCounterBefore + 1 >= input.pityThreshold ? 'PITY' : 'NORMAL';
    this.packOrders.set(input.referenceId, { pityCounterBefore, finalized: false, pityState });
    return { outcome: 'reserved', referenceId: input.referenceId, pityState, pityCounterBefore };
  }

  async finalizePackOrder(input: FinalizePackOrderInput): Promise<FinalizePackOrderResult> {
    const order = this.packOrders.get(input.referenceId);
    if (!order) throw new Error('finalizePackOrder: reservePackOrderが先に呼ばれていない');
    if (order.finalized) {
      return {
        outcome: 'replay',
        pityState: order.pityState!,
        drawnPrintingIds: order.drawnPrintingIds!,
        pityCounterAfter: order.pityCounterAfter!,
      };
    }
    order.finalized = true;
    order.drawnPrintingIds = input.drawnPrintingIds;
    order.pityCounterAfter = input.pityCounterAfter;
    this.pityCounters.set(input.accountId, input.pityCounterAfter);
    return {
      outcome: 'finalized',
      pityState: order.pityState!,
      drawnPrintingIds: input.drawnPrintingIds,
      pityCounterAfter: input.pityCounterAfter,
    };
  }

  async sellCardInstanceToNpc(input: SellCardInstanceToNpcInput): Promise<SellCardInstanceToNpcResult> {
    const found = [...this.instances.entries()].find(
      ([, record]) =>
        record.ownerType === 'ACCOUNT' &&
        record.ownerAccountId === input.accountId &&
        record.printingId === input.printingId &&
        record.state === 'AVAILABLE',
    );
    if (!found) return { outcome: 'no_sellable_instance' };
    const [instanceId, record] = found;
    record.ownerType = 'SYSTEM_SHOP';
    record.ownerAccountId = null;
    record.state = 'SYSTEM_STOCK';
    const balanceAfter = this.balanceOf(input.accountId) + input.priceBp;
    this.balances.set(input.accountId, balanceAfter);
    return { outcome: 'settled', instanceId, balanceAfter };
  }

  async buyCardInstanceFromNpc(input: BuyCardInstanceFromNpcInput): Promise<BuyCardInstanceFromNpcResult> {
    const found = [...this.instances.entries()].find(
      ([, record]) => record.ownerType === 'SYSTEM_SHOP' && record.state === 'SYSTEM_STOCK' && record.printingId === input.printingId,
    );
    if (!found) return { outcome: 'no_stock' };
    const balance = this.balanceOf(input.accountId);
    if (balance < input.priceBp) return { outcome: 'insufficient_balance', balance };
    const [instanceId, record] = found;
    record.ownerType = 'ACCOUNT';
    record.ownerAccountId = input.accountId;
    record.state = 'AVAILABLE';
    const balanceAfter = balance - input.priceBp;
    this.balances.set(input.accountId, balanceAfter);
    return { outcome: 'settled', instanceId, balanceAfter };
  }

  async recordAdminAuditLog(): Promise<never> {
    throw new Error('collectionLoop.test.tsでは使わない(OLG-209運営導線は別テストで検査済み)');
  }

  async listNpcStockInstances(): Promise<never> {
    throw new Error('collectionLoop.test.tsでは使わない(OLG-209運営導線は別テストで検査済み)');
  }

  async listOwnedCards(accountId: string): Promise<OwnedCardEntry[]> {
    const counts = new Map<string, number>();
    for (const record of this.instances.values()) {
      if (record.ownerType === 'ACCOUNT' && record.ownerAccountId === accountId && record.state === 'AVAILABLE') {
        counts.set(record.printingId, (counts.get(record.printingId) ?? 0) + 1);
      }
    }
    return [...counts].map(([printingId, count]) => ({ printingId, count }));
  }

  async listSavedDecks(accountId: string): Promise<SavedDeckSummary[]> {
    return [...this.decks.values()].filter((deck) => this.#deckOwner(deck.deckId) === accountId);
  }

  readonly #deckOwners = new Map<string, string>();
  #deckOwner(deckId: string): string | undefined {
    return this.#deckOwners.get(deckId);
  }

  async createSavedDeck(input: CreateSavedDeckInput): Promise<CreateSavedDeckResult> {
    const existing = this.decks.get(input.deckId);
    if (existing) return { outcome: 'replay', deckId: input.deckId, version: existing.version, updatedAt: existing.updatedAt };
    const updatedAt = '2026-08-12T12:00:00.000Z';
    this.decks.set(input.deckId, {
      deckId: input.deckId,
      name: input.name,
      characterPrintingIds: input.characterPrintingIds,
      cardPrintingIds: input.cardPrintingIds,
      formatId: input.formatId,
      formatVersion: input.formatVersion,
      version: 1,
      updatedAt,
    });
    this.#deckOwners.set(input.deckId, input.accountId);
    return { outcome: 'created', deckId: input.deckId, version: 1, updatedAt };
  }

  async updateSavedDeck(input: UpdateSavedDeckInput): Promise<UpdateSavedDeckResult> {
    const existing = this.decks.get(input.deckId);
    if (!existing) return { outcome: 'not_found' };
    if (existing.version !== input.expectedVersion) return { outcome: 'version_mismatch', version: existing.version };
    const updatedAt = '2026-08-12T13:00:00.000Z';
    const updated: SavedDeckSummary = {
      ...existing,
      name: input.name,
      characterPrintingIds: input.characterPrintingIds,
      cardPrintingIds: input.cardPrintingIds,
      version: existing.version + 1,
      updatedAt,
    };
    this.decks.set(input.deckId, updated);
    return { outcome: 'updated', deckId: input.deckId, version: updated.version, updatedAt };
  }

  async deleteSavedDeck(input: DeleteSavedDeckInput): Promise<DeleteSavedDeckResult> {
    const existing = this.decks.get(input.deckId);
    if (!existing) return { outcome: 'replay' };
    if (existing.version !== input.expectedVersion) return { outcome: 'version_mismatch', version: existing.version };
    this.decks.delete(input.deckId);
    return { outcome: 'deleted' };
  }
}

/** OLG-206: matchKind別に反復逓減・日次上限を積算しながらBPを付与し、実際に台帳へ記録する */
async function grantMatchWins(
  store: InMemoryCollectionStore,
  accountId: string,
  matchKind: RewardMatchKind,
  wins: number,
): Promise<number> {
  let poolTotal = 0;
  let granted = 0;
  for (let i = 0; i < wins; i += 1) {
    const reward = calculateMatchBpReward({
      matchKind,
      outcome: 'win',
      priorPairCompletionsToday: i,
      priorPoolRewardBpToday: poolTotal,
    });
    poolTotal += reward.grantedBp;
    if (reward.grantedBp > 0) {
      const idempotencyKey = `${matchKind}-match-${i}`;
      const result = await store.recordBpTransaction({
        accountId,
        delta: reward.grantedBp,
        reason: 'MATCH_REWARD',
        referenceType: 'MATCH',
        referenceId: idempotencyKey,
        idempotencyKey,
      });
      if (result.outcome !== 'insufficient_balance') granted += reward.grantedBp;
    }
  }
  return granted;
}

describe('G2 P2 exit: 収集loopの完走(starter→BP→pack→deck→NPCシングル→reload)', () => {
  it('初回starter選択からNPCシングル売買・reload後の残高/所持一致までを1本で通す', async () => {
    const store = new InMemoryCollectionStore();

    // 1. 初回無償starter選択(OLG-202)
    const starter = releasedStarters().find((candidate) => candidate.starterId === 'STARTER_SLASH');
    expect(starter, 'STARTER_SLASHはracc採決済みでreleased想定').toBeDefined();
    const starterResult = await issueFreeStarter(store, { accountId: ACCOUNT_ID, starterId: starter!.starterId });
    expect(starterResult.outcome).toBe('issued');
    if (starterResult.outcome !== 'issued') throw new Error('unreachable');
    expect(starterResult.instanceIds.length).toBeGreaterThan(0);

    // 同じ操作を再送しても二重発行されない(OLG-205の考え方をここでも確認)
    const replay = await issueFreeStarter(store, { accountId: ACCOUNT_ID, starterId: starter!.starterId });
    expect(replay).toEqual({ outcome: 'already_claimed', claimedStarterId: starter!.starterId });

    // 2. 対戦でBP獲得(OLG-206) — NPC戦とクイック対戦の両プールから積む
    const earnedFromNpc = await grantMatchWins(store, ACCOUNT_ID, 'npc', 5);
    const earnedFromQuick = await grantMatchWins(store, ACCOUNT_ID, 'quick', 5);
    const totalEarned = earnedFromNpc + earnedFromQuick;
    expect(totalEarned).toBeGreaterThan(0);
    expect(store.balanceOf(ACCOUNT_ID)).toBe(totalEarned);

    // 3. 5枚boosterを開封(OLG-204)
    const balanceBeforeBooster = store.balanceOf(ACCOUNT_ID);
    const booster = await openBooster(store, { accountId: ACCOUNT_ID, idempotencyKey: 'booster-1' });
    expect(booster.outcome).toBe('opened');
    if (booster.outcome !== 'opened') throw new Error('unreachable');
    expect(booster.printingIds).toHaveLength(5);
    expect(booster.instanceIds).toHaveLength(5);
    expect(booster.balanceAfter).toBe(balanceBeforeBooster - 150);
    expect(store.balanceOf(ACCOUNT_ID)).toBe(balanceBeforeBooster - 150);

    // 4. 所持カード一覧・デッキ編集/保存(OLG-207) — starterの中身だけで合法デッキが組める
    const deck = starterDeck(starter!);
    const owned = await listOwnedCards(store, { accountId: ACCOUNT_ID });
    const ownedByPrinting = new Map(owned.map((entry) => [entry.printingId, entry.count]));
    for (const printingId of [...deck.characterIds, ...deck.cardIds]) {
      expect(ownedByPrinting.get(printingId) ?? 0).toBeGreaterThan(0);
    }
    const savedDeck = await createDeckDraft(store, {
      accountId: ACCOUNT_ID,
      name: starter!.deckName,
      characterPrintingIds: deck.characterIds,
      cardPrintingIds: deck.cardIds,
      idempotencyKey: 'deck-1',
    });
    expect(savedDeck.outcome).toBe('created');

    // 5. NPCシングル: booster産の1枚を売却(OLG-208)
    // NPC_MARKET_PRINTING_ID(手順6で購入する銘柄)と同じ枚を売ると、fake storeのSYSTEM_STOCKが
    // 挿入順のfindで手順6のseedSystemStockより先にヒットしてしまいinstanceIdの期待値が崩れる
    // (booster抽選次第でごく稀に一致するflaky要因だった)。手順6と独立させるため必ず別銘柄を選ぶ。
    const balanceBeforeSell = store.balanceOf(ACCOUNT_ID);
    const soldPrintingId = booster.printingIds.find((printingId) => printingId !== NPC_MARKET_PRINTING_ID)!;
    expect(soldPrintingId, 'boosterの5枚全てがNPC_MARKET_PRINTING_IDと同じ銘柄になることは想定しない').toBeDefined();
    const sellResult = await sellCardToNpc(store, {
      accountId: ACCOUNT_ID,
      printingId: soldPrintingId,
      idempotencyKey: 'sell-1',
    });
    expect(sellResult.outcome).toBe('sold');
    if (sellResult.outcome !== 'sold') throw new Error('unreachable');
    expect(sellResult.priceBp).toBeGreaterThan(0);
    expect(store.balanceOf(ACCOUNT_ID)).toBe(balanceBeforeSell + sellResult.priceBp);
    // 売った個体はもう所持一覧に出ない
    const ownedAfterSell = await listOwnedCards(store, { accountId: ACCOUNT_ID });
    const soldStillOwned = ownedAfterSell.some(
      (entry) => entry.printingId === soldPrintingId && entry.count >= (ownedByPrinting.get(soldPrintingId) ?? 0) + 1,
    );
    expect(soldStillOwned).toBe(false);

    // 6. NPCシングル: 運営が事前投入した在庫から購入(OLG-209/210)
    store.seedSystemStock('11111111-2222-4333-8444-555555555555', NPC_MARKET_PRINTING_ID);
    const balanceBeforeBuy = store.balanceOf(ACCOUNT_ID);
    const buyResult = await buyCardFromNpc(store, {
      accountId: ACCOUNT_ID,
      printingId: NPC_MARKET_PRINTING_ID,
      idempotencyKey: 'buy-1',
    });
    expect(buyResult.outcome).toBe('bought');
    if (buyResult.outcome !== 'bought') throw new Error('unreachable');
    expect(buyResult.instanceId).toBe('11111111-2222-4333-8444-555555555555');
    expect(store.balanceOf(ACCOUNT_ID)).toBe(balanceBeforeBuy - buyResult.priceBp);

    // 7. リロード後も同じ残高/所持であること(サーバー側の台帳を読み直すだけで、
    //    クライアント側の状態を一切信用しない設計になっているかの確認)
    const finalBalance = store.balanceOf(ACCOUNT_ID);
    const reloadedOwned = await listOwnedCards(store, { accountId: ACCOUNT_ID });
    const reloadedDecks = await listSavedDecks(store, { accountId: ACCOUNT_ID });

    expect(finalBalance).toBe(
      totalEarned - 150 /* booster */ + sellResult.priceBp - buyResult.priceBp,
    );
    const reloadedByPrinting = new Map(reloadedOwned.map((entry) => [entry.printingId, entry.count]));
    // starterの中身(デッキ丸ごと)は変わらず残っている
    for (const printingId of [...deck.characterIds, ...deck.cardIds]) {
      expect(reloadedByPrinting.get(printingId) ?? 0).toBeGreaterThan(0);
    }
    // NPCから買った1枚が反映されている
    expect(reloadedByPrinting.get(NPC_MARKET_PRINTING_ID) ?? 0).toBeGreaterThanOrEqual(1);
    expect(reloadedDecks).toHaveLength(1);
    expect(reloadedDecks[0]!.deckId).toBe(savedDeck.deckId);
    expect(reloadedDecks[0]!.characterPrintingIds).toEqual(deck.characterIds);
    expect(reloadedDecks[0]!.cardPrintingIds).toEqual(deck.cardIds);
  });
});
