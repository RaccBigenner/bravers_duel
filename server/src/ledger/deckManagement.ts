/**
 * OLG-207: 所持カードから組んだデッキの保存/更新。
 *
 * 保存を許す前に必ず2つを検査する:
 * 1. engineのcheckDeckForSave(DEFAULT_FORMAT) — 40枚・キャラ3枠ちょうど・同名上限等の合法性
 *    (docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 5.4「デッキ保存時・キュー参加時・
 *    試合開始直前の3回検証する」の1回目)。判定本体はサーバー/クライアントで重複させない。
 * 2. store.listOwnedCardsとの突合 — キャラ枠・40枚側を合わせて、printingId単位で
 *    「所持数を超える枚数を要求していないか」を検査する(所持していないカードで
 *    デッキを組めてしまうとOLG-207の前提が崩れる)。
 *
 * deck_idはOLG-202/204と同じ考え方で、accountId+Idempotency-Keyから決定的に導く
 * (server/src/ledger/deterministicDeckId.ts)。同じキーの再送は同じdeck_idに収束する。
 */
import {
  DEFAULT_FORMAT,
  checkDeckForSave,
  describeDeckViolations,
  type DeckLegality,
  type DeckList,
} from '../battle/engineBattleAdapter';
import { deterministicDeckId } from './deterministicDeckId';
import type {
  CreateSavedDeckResult,
  DeckStore,
  DeleteSavedDeckResult,
  OwnedCardEntry,
  SavedDeckSummary,
  UpdateSavedDeckResult,
} from './deckStore';

export type DeckManagementErrorCode = 'DECK_ILLEGAL' | 'DECK_CARDS_NOT_OWNED';

export class DeckManagementError extends Error {
  constructor(
    public readonly code: DeckManagementErrorCode,
    public readonly detail: DeckLegality | { printingId: string; owned: number; requested: number }[],
  ) {
    super(code);
    this.name = 'DeckManagementError';
  }
}

/** 1アカウントの同じデッキ保存操作をこの1本のreferenceへ収束させる。同じキーの再送は同じ結果になる */
function deckReferenceId(accountId: string, idempotencyKey: string): string {
  return `${accountId}-${idempotencyKey}`;
}

/** キャラ枠と40枚側を合わせて、printingId単位で所持数を超える要求をしていないか調べる */
function assertWithinOwnedCards(deck: DeckList, owned: OwnedCardEntry[]): void {
  const ownedByPrinting = new Map(owned.map((entry) => [entry.printingId, entry.count]));
  const requestedByPrinting = new Map<string, number>();
  for (const printingId of [...deck.characterIds, ...deck.cardIds]) {
    requestedByPrinting.set(printingId, (requestedByPrinting.get(printingId) ?? 0) + 1);
  }
  const shortfalls: { printingId: string; owned: number; requested: number }[] = [];
  for (const [printingId, requested] of requestedByPrinting) {
    const availableCount = ownedByPrinting.get(printingId) ?? 0;
    if (requested > availableCount) {
      shortfalls.push({ printingId, owned: availableCount, requested });
    }
  }
  if (shortfalls.length > 0) throw new DeckManagementError('DECK_CARDS_NOT_OWNED', shortfalls);
}

function assertLegalDeck(deck: DeckList): void {
  const legality = checkDeckForSave(deck, DEFAULT_FORMAT);
  if (!legality.legal) throw new DeckManagementError('DECK_ILLEGAL', legality);
}

export interface ListOwnedCardsInput {
  accountId: string;
}

export async function listOwnedCards(
  store: DeckStore,
  input: ListOwnedCardsInput,
): Promise<OwnedCardEntry[]> {
  return store.listOwnedCards(input.accountId);
}

export interface ListSavedDecksInput {
  accountId: string;
}

export async function listSavedDecks(
  store: DeckStore,
  input: ListSavedDecksInput,
): Promise<SavedDeckSummary[]> {
  return store.listSavedDecks(input.accountId);
}

export interface CreateDeckDraftInput {
  accountId: string;
  name: string;
  characterPrintingIds: string[];
  cardPrintingIds: string[];
  idempotencyKey: string;
}

export async function createDeckDraft(
  store: DeckStore,
  input: CreateDeckDraftInput,
): Promise<CreateSavedDeckResult> {
  const deck: DeckList = { characterIds: input.characterPrintingIds, cardIds: input.cardPrintingIds };
  assertLegalDeck(deck);
  const owned = await store.listOwnedCards(input.accountId);
  assertWithinOwnedCards(deck, owned);

  const referenceId = deckReferenceId(input.accountId, input.idempotencyKey);
  const deckId = await deterministicDeckId(input.accountId, referenceId);
  return store.createSavedDeck({
    deckId,
    accountId: input.accountId,
    name: input.name,
    characterPrintingIds: input.characterPrintingIds,
    cardPrintingIds: input.cardPrintingIds,
    formatId: DEFAULT_FORMAT.formatId,
    formatVersion: DEFAULT_FORMAT.version,
    referenceId,
  });
}

export interface UpdateDeckDraftInput {
  accountId: string;
  deckId: string;
  expectedVersion: number;
  name: string;
  characterPrintingIds: string[];
  cardPrintingIds: string[];
}

export async function updateDeckDraft(
  store: DeckStore,
  input: UpdateDeckDraftInput,
): Promise<UpdateSavedDeckResult> {
  const deck: DeckList = { characterIds: input.characterPrintingIds, cardIds: input.cardPrintingIds };
  assertLegalDeck(deck);
  const owned = await store.listOwnedCards(input.accountId);
  assertWithinOwnedCards(deck, owned);

  return store.updateSavedDeck({
    deckId: input.deckId,
    accountId: input.accountId,
    expectedVersion: input.expectedVersion,
    name: input.name,
    characterPrintingIds: input.characterPrintingIds,
    cardPrintingIds: input.cardPrintingIds,
    formatId: DEFAULT_FORMAT.formatId,
    formatVersion: DEFAULT_FORMAT.version,
  });
}

export interface DeleteDeckDraftInput {
  accountId: string;
  deckId: string;
  expectedVersion: number;
}

export async function deleteDeckDraft(
  store: DeckStore,
  input: DeleteDeckDraftInput,
): Promise<DeleteSavedDeckResult> {
  return store.deleteSavedDeck({
    deckId: input.deckId,
    accountId: input.accountId,
    expectedVersion: input.expectedVersion,
  });
}

export { describeDeckViolations };
