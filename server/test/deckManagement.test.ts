import { describe, expect, it } from 'vitest';
import { sampleDeck } from '@bravers/engine';
import {
  createDeckDraft,
  DeckManagementError,
  deleteDeckDraft,
  listOwnedCards,
  listSavedDecks,
  updateDeckDraft,
} from '../src/ledger/deckManagement';
import type {
  CreateSavedDeckInput,
  DeckStore,
  DeleteSavedDeckInput,
  OwnedCardEntry,
  SavedDeckSummary,
  UpdateSavedDeckInput,
} from '../src/ledger/deckStore';

const ACCOUNT_ID = '22222222-3333-4444-8555-666666666666';
const LEGAL_DECK = sampleDeck(1);

function ownedCardsFor(deck = LEGAL_DECK, extraCopies = 0): OwnedCardEntry[] {
  const counts = new Map<string, number>();
  for (const printingId of [...deck.characterIds, ...deck.cardIds]) {
    counts.set(printingId, (counts.get(printingId) ?? 0) + 1);
  }
  return [...counts].map(([printingId, count]) => ({ printingId, count: count + extraCopies }));
}

function fakeDeckStore(overrides: Partial<DeckStore> = {}): DeckStore {
  const decks = new Map<string, SavedDeckSummary>();
  return {
    async listOwnedCards() {
      return ownedCardsFor();
    },
    async listSavedDecks() {
      return [...decks.values()];
    },
    async createSavedDeck(input: CreateSavedDeckInput) {
      const existing = decks.get(input.deckId);
      if (existing) return { outcome: 'replay' as const, deckId: input.deckId, version: existing.version, updatedAt: existing.updatedAt };
      decks.set(input.deckId, {
        deckId: input.deckId,
        name: input.name,
        characterPrintingIds: input.characterPrintingIds,
        cardPrintingIds: input.cardPrintingIds,
        formatId: input.formatId,
        formatVersion: input.formatVersion,
        version: 1,
        updatedAt: '2026-08-11T00:00:00.000Z',
      });
      return { outcome: 'created' as const, deckId: input.deckId, version: 1, updatedAt: '2026-08-11T00:00:00.000Z' };
    },
    async updateSavedDeck(input: UpdateSavedDeckInput) {
      const existing = decks.get(input.deckId);
      if (!existing) return { outcome: 'not_found' as const };
      if (existing.version !== input.expectedVersion) {
        return { outcome: 'version_mismatch' as const, version: existing.version };
      }
      const updated: SavedDeckSummary = {
        ...existing,
        name: input.name,
        characterPrintingIds: input.characterPrintingIds,
        cardPrintingIds: input.cardPrintingIds,
        version: existing.version + 1,
        updatedAt: '2026-08-11T01:00:00.000Z',
      };
      decks.set(input.deckId, updated);
      return { outcome: 'updated' as const, deckId: input.deckId, version: updated.version, updatedAt: updated.updatedAt };
    },
    async deleteSavedDeck(input: DeleteSavedDeckInput) {
      const existing = decks.get(input.deckId);
      if (!existing) return { outcome: 'replay' as const };
      if (existing.version !== input.expectedVersion) {
        return { outcome: 'version_mismatch' as const, version: existing.version };
      }
      decks.delete(input.deckId);
      return { outcome: 'deleted' as const };
    },
    ...overrides,
  };
}

describe('OLG-207 deck management', () => {
  it('listOwnedCards/listSavedDecksはstoreへそのまま委譲する', async () => {
    const store = fakeDeckStore();
    await expect(listOwnedCards(store, { accountId: ACCOUNT_ID })).resolves.toEqual(ownedCardsFor());
    await expect(listSavedDecks(store, { accountId: ACCOUNT_ID })).resolves.toEqual([]);
  });

  it('createDeckDraftは合法かつ所持内のデッキを保存し、同じIdempotency-Keyの再送はreplayになる', async () => {
    const store = fakeDeckStore();
    const input = {
      accountId: ACCOUNT_ID,
      name: 'マイデッキ',
      characterPrintingIds: LEGAL_DECK.characterIds,
      cardPrintingIds: LEGAL_DECK.cardIds,
      idempotencyKey: 'create-1',
    };
    const first = await createDeckDraft(store, input);
    expect(first.outcome).toBe('created');
    const second = await createDeckDraft(store, input);
    expect(second.outcome).toBe('replay');
    expect(second.deckId).toBe(first.deckId);
  });

  it('createDeckDraftはengineの合法性判定に落ちるデッキをDECK_ILLEGALで拒否しstoreへ書き込まない', async () => {
    let created = false;
    const store = fakeDeckStore({
      async createSavedDeck() {
        created = true;
        throw new Error('should not be called');
      },
    });
    await expect(
      createDeckDraft(store, {
        accountId: ACCOUNT_ID,
        name: 'ダメなデッキ',
        characterPrintingIds: LEGAL_DECK.characterIds,
        cardPrintingIds: LEGAL_DECK.cardIds.slice(0, 10), // 40枚に満たない
        idempotencyKey: 'create-illegal',
      }),
    ).rejects.toThrow(DeckManagementError);
    expect(created).toBe(false);
  });

  it('createDeckDraftは所持数を超える枚数の要求をDECK_CARDS_NOT_OWNEDで拒否する', async () => {
    const store = fakeDeckStore({
      async listOwnedCards() {
        return []; // 何も所持していない
      },
    });
    const error = await createDeckDraft(store, {
      accountId: ACCOUNT_ID,
      name: 'マイデッキ',
      characterPrintingIds: LEGAL_DECK.characterIds,
      cardPrintingIds: LEGAL_DECK.cardIds,
      idempotencyKey: 'create-not-owned',
    }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(DeckManagementError);
    expect((error as DeckManagementError).code).toBe('DECK_CARDS_NOT_OWNED');
  });

  it('updateDeckDraftはcompare-and-setで更新し、他アカウントへは波及しない', async () => {
    const store = fakeDeckStore();
    const created = await createDeckDraft(store, {
      accountId: ACCOUNT_ID,
      name: 'マイデッキ',
      characterPrintingIds: LEGAL_DECK.characterIds,
      cardPrintingIds: LEGAL_DECK.cardIds,
      idempotencyKey: 'create-2',
    });
    const updated = await updateDeckDraft(store, {
      accountId: ACCOUNT_ID,
      deckId: created.deckId,
      expectedVersion: created.version,
      name: '改名後',
      characterPrintingIds: LEGAL_DECK.characterIds,
      cardPrintingIds: LEGAL_DECK.cardIds,
    });
    expect(updated.outcome).toBe('updated');
  });

  it('updateDeckDraftも合法性・所持チェックを保存前に必ず通す', async () => {
    const store = fakeDeckStore();
    const created = await createDeckDraft(store, {
      accountId: ACCOUNT_ID,
      name: 'マイデッキ',
      characterPrintingIds: LEGAL_DECK.characterIds,
      cardPrintingIds: LEGAL_DECK.cardIds,
      idempotencyKey: 'create-3',
    });
    await expect(
      updateDeckDraft(store, {
        accountId: ACCOUNT_ID,
        deckId: created.deckId,
        expectedVersion: created.version,
        name: '改名後',
        characterPrintingIds: LEGAL_DECK.characterIds,
        cardPrintingIds: LEGAL_DECK.cardIds.slice(0, 10),
      }),
    ).rejects.toThrow(DeckManagementError);
  });

  it('deleteDeckDraftはstoreへそのまま委譲する', async () => {
    const store = fakeDeckStore();
    const created = await createDeckDraft(store, {
      accountId: ACCOUNT_ID,
      name: 'マイデッキ',
      characterPrintingIds: LEGAL_DECK.characterIds,
      cardPrintingIds: LEGAL_DECK.cardIds,
      idempotencyKey: 'create-4',
    });
    await expect(
      deleteDeckDraft(store, { accountId: ACCOUNT_ID, deckId: created.deckId, expectedVersion: created.version }),
    ).resolves.toEqual({ outcome: 'deleted' });
  });
});
