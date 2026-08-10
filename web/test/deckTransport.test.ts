import { describe, expect, it } from 'vitest';
import {
  BrowserDeckTransport,
  DECK_CLIENT_HEADER,
  DECK_CLIENT_HEADER_VALUE,
  DeckTransportError,
} from '../src/online/deckTransport';

const DRAFT = {
  name: 'マイデッキ',
  characterPrintingIds: ['1-C001-SR', '1-C002-SR'],
  cardPrintingIds: Array.from({ length: 40 }, () => '1-C001-SR'),
};

function res(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('OLG-207 deckTransport', () => {
  it('listOwnedCardsはsame-origin GETでカードを取得しヘッダーを付与する', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({ input: String(input), init });
      return res({ type: 'ownedCards', cards: [{ printingId: '1-C001-SR', count: 3 }] });
    };
    const transport = new BrowserDeckTransport({ fetch });

    const cards = await transport.listOwnedCards();

    expect(cards).toEqual([{ printingId: '1-C001-SR', count: 3 }]);
    expect(calls[0]?.input).toBe('/me/cards');
    expect(calls[0]?.init).toMatchObject({ method: 'GET', credentials: 'same-origin', cache: 'no-store' });
    expect(new Headers(calls[0]?.init.headers).get(DECK_CLIENT_HEADER)).toBe(DECK_CLIENT_HEADER_VALUE);
  });

  it('listOwnedCardsは401をsessionエラーへ分類する', async () => {
    const transport = new BrowserDeckTransport({ fetch: async () => res({ error: 'SESSION_REQUIRED' }, 401) });
    await expect(transport.listOwnedCards()).rejects.toMatchObject({ kind: 'session', status: 401 });
  });

  it('listDecksはcards:[]でも例外にせず空配列を返す', async () => {
    const transport = new BrowserDeckTransport({
      fetch: async () => res({ type: 'savedDecks', decks: [] }),
    });
    await expect(transport.listDecks()).resolves.toEqual([]);
  });

  it('createDeckはIdempotency-Keyヘッダーを付けてPOSTし、201をSaveOutcomeへ変換する', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({ input: String(input), init });
      return res({ deckId: 'd1', version: 1, updatedAt: '2026-08-11T00:00:00.000Z' }, 201);
    };
    const transport = new BrowserDeckTransport({ fetch });

    const outcome = await transport.createDeck(DRAFT, 'idem-1');

    expect(outcome).toEqual({ deckId: 'd1', version: 1, updatedAt: '2026-08-11T00:00:00.000Z' });
    expect(calls[0]?.input).toBe('/me/decks');
    expect(new Headers(calls[0]?.init.headers).get('Idempotency-Key')).toBe('idem-1');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual(DRAFT);
  });

  it('createDeckは422 DECK_ILLEGAL/409 DECK_CARDS_NOT_OWNEDを分類する', async () => {
    const responses = [
      res({ error: 'DECK_ILLEGAL', legality: {} }, 422),
      res({ error: 'DECK_CARDS_NOT_OWNED', shortfalls: [] }, 409),
    ];
    const transport = new BrowserDeckTransport({ fetch: async () => responses.shift()! });
    await expect(transport.createDeck(DRAFT, 'idem-2')).rejects.toMatchObject({ kind: 'illegal', status: 422 });
    await expect(transport.createDeck(DRAFT, 'idem-3')).rejects.toMatchObject({ kind: 'not_owned', status: 409 });
  });

  it('updateDeckはexpectedVersionをbodyへ含め、version_mismatchをcurrentVersion付きで分類する', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({ input: String(input), init });
      return res({ error: 'DECK_VERSION_MISMATCH', version: 4 }, 409);
    };
    const transport = new BrowserDeckTransport({ fetch });

    await expect(transport.updateDeck('d1', 2, DRAFT)).rejects.toMatchObject({
      kind: 'version_mismatch',
      status: 409,
      currentVersion: 4,
    });
    expect(calls[0]?.input).toBe('/me/decks/update');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ deckId: 'd1', expectedVersion: 2, ...DRAFT });
  });

  it('deleteDeckは200で正常終了し、404をnot_foundへ分類する', async () => {
    const okTransport = new BrowserDeckTransport({ fetch: async () => res({ deleted: true }) });
    await expect(okTransport.deleteDeck('d1', 1)).resolves.toBeUndefined();

    const notFoundTransport = new BrowserDeckTransport({
      fetch: async () => res({ error: 'DECK_NOT_FOUND' }, 404),
    });
    await expect(notFoundTransport.deleteDeck('d1', 1)).rejects.toMatchObject({ kind: 'not_found', status: 404 });
  });

  it('温度感エラー(502/503/504)はtemporaryへ、想定外bodyはprotocolへ分類する', async () => {
    const responses = [res('boom', 503), res('not json', 200)];
    const transport = new BrowserDeckTransport({ fetch: async () => responses.shift()! });
    await expect(transport.listOwnedCards()).rejects.toMatchObject({ kind: 'temporary', status: 503 });
    await expect(transport.listOwnedCards()).rejects.toMatchObject({ kind: 'protocol' });
  });

  it('fetch自体が例外を投げてもDeckTransportError(temporary)に正規化する', async () => {
    const transport = new BrowserDeckTransport({
      fetch: async () => {
        throw new Error('network down');
      },
    });
    await expect(transport.listOwnedCards()).rejects.toBeInstanceOf(DeckTransportError);
    await expect(transport.listOwnedCards()).rejects.toMatchObject({ kind: 'temporary' });
  });
});
