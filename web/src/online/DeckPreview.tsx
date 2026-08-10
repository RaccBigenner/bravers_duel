/**
 * 画面確認・スクリーンショット用のプレビュー（StarterSelectPreview.tsx と同じ狙い）。
 * 実サーバーを起動しなくても、`?__deck_preview=list|empty|draft` で
 * MyDecks/DeckDraft の主要な状態を再現できる。本番ビルドには出ない(`import.meta.env.DEV`限定)。
 */
import { sampleDeck } from '@bravers/engine';
import type { BrowserDeckTransport, OwnedCardEntry, SavedDeckSummary } from './deckTransport';
import { DeckDraft } from '../pages/DeckDraft';
import { MyDecks } from '../pages/MyDecks';

const FIXTURE_DECK = sampleDeck(7);

function fixtureOwnedCards(): OwnedCardEntry[] {
  const counts = new Map<string, number>();
  for (const printingId of [...FIXTURE_DECK.characterIds, ...FIXTURE_DECK.cardIds]) {
    counts.set(printingId, (counts.get(printingId) ?? 0) + 1);
  }
  // 実際の所持は組んだデッキより少し余裕を持たせる（差し替え候補があるように見せる）
  return [...counts].map(([printingId, count]) => ({ printingId, count: count + 1 }));
}

function fixtureSavedDeck(): SavedDeckSummary {
  return {
    deckId: 'preview-deck-1',
    name: '剣聖アタック',
    characterPrintingIds: FIXTURE_DECK.characterIds,
    cardPrintingIds: FIXTURE_DECK.cardIds,
    formatId: 'FREE_V1',
    formatVersion: 1,
    version: 1,
    updatedAt: '2026-08-11T00:00:00.000Z',
  };
}

function fakeListTransport(mode: 'list' | 'empty'): Pick<BrowserDeckTransport, 'listDecks' | 'deleteDeck'> {
  return {
    async listDecks() {
      return mode === 'empty' ? [] : [fixtureSavedDeck()];
    },
    async deleteDeck() {
      /* preview: 何もしない */
    },
  };
}

function fakeDraftTransport(): Pick<BrowserDeckTransport, 'listOwnedCards' | 'createDeck' | 'updateDeck'> {
  return {
    async listOwnedCards() {
      return fixtureOwnedCards();
    },
    async createDeck() {
      return { deckId: 'preview-deck-new', version: 1, updatedAt: '2026-08-11T00:00:00.000Z' };
    },
    async updateDeck(deckId, expectedVersion) {
      return { deckId, version: expectedVersion + 1, updatedAt: '2026-08-11T00:00:00.000Z' };
    },
  };
}

export function DeckPreview({ mode }: { mode: 'list' | 'empty' | 'draft' }) {
  if (mode === 'draft') {
    return (
      <DeckDraft
        existing={fixtureSavedDeck()}
        onBack={() => undefined}
        transport={fakeDraftTransport()}
      />
    );
  }
  return (
    <MyDecks
      onBack={() => undefined}
      onCreateNew={() => undefined}
      onEdit={() => undefined}
      transport={fakeListTransport(mode)}
    />
  );
}
