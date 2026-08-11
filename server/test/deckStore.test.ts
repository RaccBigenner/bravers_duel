import { describe, expect, it, vi } from 'vitest';
import {
  DeckStoreError,
  SupabaseDeckStore,
  type CreateSavedDeckInput,
  type DeleteSavedDeckInput,
  type UpdateSavedDeckInput,
} from '../src/ledger/deckStore';
import type { SessionStoreCredential } from '../src/auth/supabaseSessionStore';

const DECK_ID = '11111111-2222-4333-8444-555555555555';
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

function createInput(overrides: Partial<CreateSavedDeckInput> = {}): CreateSavedDeckInput {
  return {
    deckId: DECK_ID,
    accountId: ACCOUNT_ID,
    name: 'マイデッキ',
    characterPrintingIds: ['1-C001-SR', '1-C002-SR'],
    cardPrintingIds: Array.from({ length: 40 }, () => '1-C001-SR'),
    formatId: 'FREE_V1',
    formatVersion: 1,
    referenceId: `${ACCOUNT_ID}-idem-1`,
    ...overrides,
  };
}

function updateInput(overrides: Partial<UpdateSavedDeckInput> = {}): UpdateSavedDeckInput {
  return {
    deckId: DECK_ID,
    accountId: ACCOUNT_ID,
    expectedVersion: 1,
    name: '改名後',
    characterPrintingIds: ['1-C001-SR', '1-C002-SR'],
    cardPrintingIds: Array.from({ length: 40 }, () => '1-C001-SR'),
    formatId: 'FREE_V1',
    formatVersion: 1,
    ...overrides,
  };
}

function deleteInput(overrides: Partial<DeleteSavedDeckInput> = {}): DeleteSavedDeckInput {
  return { deckId: DECK_ID, accountId: ACCOUNT_ID, expectedVersion: 1, ...overrides };
}

describe('OLG-207 deck store', () => {
  it('listOwnedCardsがsecret keyでRPCを叩き所持カードを型で返す', async () => {
    const fetchMock = vi.fn(async () =>
      json([{ printing_id: '1-C001-SR', count: 3 }]),
    );
    const store = new SupabaseDeckStore(credential, { fetch: fetchMock });

    await expect(store.listOwnedCards(ACCOUNT_ID)).resolves.toEqual([
      { printingId: '1-C001-SR', count: 3 },
    ]);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:54321/rest/v1/rpc/list_owned_cards');
    expect(new Headers(init.headers).get('apikey')).toBe(SECRET);
    expect(JSON.parse(String(init.body))).toEqual({ p_account_id: ACCOUNT_ID });
  });

  it('listOwnedCardsは不正な行をRESPONSE_INVALIDとして拒否する', async () => {
    const fetchMock = vi.fn(async () => json([{ printing_id: 'not-a-printing-id', count: 1 }]));
    const store = new SupabaseDeckStore(credential, { fetch: fetchMock });

    await expect(store.listOwnedCards(ACCOUNT_ID)).rejects.toMatchObject({
      code: 'DECK_STORE_RESPONSE_INVALID',
    });
  });

  it('listSavedDecksが保存済みデッキの一覧を型で返す', async () => {
    const fetchMock = vi.fn(async () =>
      json([
        {
          deck_id: DECK_ID,
          name: 'マイデッキ',
          character_printing_ids: ['1-C001-SR', '1-C002-SR'],
          card_printing_ids: ['1-C001-SR', '1-C001-SR'],
          format_id: 'FREE_V1',
          format_version: 1,
          version: 1,
          updated_at: '2026-08-11T00:00:00.000Z',
        },
      ]),
    );
    const store = new SupabaseDeckStore(credential, { fetch: fetchMock });

    await expect(store.listSavedDecks(ACCOUNT_ID)).resolves.toEqual([
      {
        deckId: DECK_ID,
        name: 'マイデッキ',
        characterPrintingIds: ['1-C001-SR', '1-C002-SR'],
        cardPrintingIds: ['1-C001-SR', '1-C001-SR'],
        formatId: 'FREE_V1',
        formatVersion: 1,
        version: 1,
        updatedAt: '2026-08-11T00:00:00.000Z',
      },
    ]);
  });

  it('createSavedDeckがcreated/replayを型で返し、body内容をそのまま転送する', async () => {
    const fetchMock = vi.fn(async () =>
      json({
        state: 'created',
        deck_id: DECK_ID,
        version: 1,
        updated_at: '2026-08-11T00:00:00.000Z',
      }),
    );
    const store = new SupabaseDeckStore(credential, { fetch: fetchMock });
    const input = createInput();

    await expect(store.createSavedDeck(input)).resolves.toEqual({
      outcome: 'created',
      deckId: DECK_ID,
      version: 1,
      updatedAt: '2026-08-11T00:00:00.000Z',
    });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:54321/rest/v1/rpc/create_saved_deck');
    expect(JSON.parse(String(init.body))).toEqual({
      p_deck_id: DECK_ID,
      p_account_id: ACCOUNT_ID,
      p_name: 'マイデッキ',
      p_character_printing_ids: input.characterPrintingIds,
      p_card_printing_ids: input.cardPrintingIds,
      p_format_id: 'FREE_V1',
      p_format_version: 1,
      p_reference_id: input.referenceId,
    });
  });

  it('createSavedDeckは形式不正なprintingIdをRPCを呼ばず拒否する', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'created' }));
    const store = new SupabaseDeckStore(credential, { fetch: fetchMock });

    await expect(
      store.createSavedDeck(createInput({ cardPrintingIds: ['not-a-printing-id'] })),
    ).rejects.toThrow(DeckStoreError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('updateSavedDeckはnot_found/version_mismatch/updated/replayを型で返す', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ state: 'not_found' }))
      .mockResolvedValueOnce(json({ state: 'version_mismatch', version: 3 }))
      .mockResolvedValueOnce(
        json({ state: 'updated', deck_id: DECK_ID, version: 2, updated_at: '2026-08-11T00:00:00.000Z' }),
      );
    const store = new SupabaseDeckStore(credential, { fetch: fetchMock });

    await expect(store.updateSavedDeck(updateInput())).resolves.toEqual({ outcome: 'not_found' });
    await expect(store.updateSavedDeck(updateInput())).resolves.toEqual({
      outcome: 'version_mismatch',
      version: 3,
    });
    await expect(store.updateSavedDeck(updateInput())).resolves.toEqual({
      outcome: 'updated',
      deckId: DECK_ID,
      version: 2,
      updatedAt: '2026-08-11T00:00:00.000Z',
    });
  });

  it('deleteSavedDeckはdeleted/replay/version_mismatchを型で返す', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ state: 'deleted' }))
      .mockResolvedValueOnce(json({ state: 'replay' }))
      .mockResolvedValueOnce(json({ state: 'version_mismatch', version: 5 }));
    const store = new SupabaseDeckStore(credential, { fetch: fetchMock });

    await expect(store.deleteSavedDeck(deleteInput())).resolves.toEqual({ outcome: 'deleted' });
    await expect(store.deleteSavedDeck(deleteInput())).resolves.toEqual({ outcome: 'replay' });
    await expect(store.deleteSavedDeck(deleteInput())).resolves.toEqual({
      outcome: 'version_mismatch',
      version: 5,
    });
  });

  it('RPCがHTTPエラーを返すとUNAVAILABLEとして拒否する', async () => {
    const fetchMock = vi.fn(async () => json({ error: 'boom' }, 500));
    const store = new SupabaseDeckStore(credential, { fetch: fetchMock });

    await expect(store.listOwnedCards(ACCOUNT_ID)).rejects.toMatchObject({
      code: 'DECK_STORE_UNAVAILABLE',
    });
  });
});
