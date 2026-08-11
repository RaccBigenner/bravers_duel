/**
 * OLG-207 Web UI: 所持カード一覧・保存デッキのAPI通信。
 * server/src/http/deckController.ts の GET /me/cards・GET/POST /me/decks・
 * POST /me/decks/update・POST /me/decks/delete を呼ぶ。
 *
 * collectionTransport.ts/shopTransport.tsと同じ流儀（依存性注入・レスポンスサイズ上限・
 * エラー種別への分類）に揃える。
 */
export const DECK_CLIENT_HEADER = 'X-Bravers-Duel-Client';
export const DECK_CLIENT_HEADER_VALUE = 'web-v1';
const MAX_DECK_RESPONSE_BYTES = 64 * 1024;

export interface OwnedCardEntry {
  printingId: string;
  count: number;
}

export interface SavedDeckSummary {
  deckId: string;
  name: string;
  characterPrintingIds: string[];
  cardPrintingIds: string[];
  formatId: string;
  formatVersion: number;
  version: number;
  updatedAt: string;
}

export interface SaveDeckDraft {
  name: string;
  characterPrintingIds: string[];
  cardPrintingIds: string[];
}

export type DeckTransportErrorKind =
  | 'session'
  | 'illegal'
  | 'not_owned'
  | 'not_found'
  | 'version_mismatch'
  | 'temporary'
  | 'protocol';

export class DeckTransportError extends Error {
  constructor(
    public readonly kind: DeckTransportErrorKind,
    public readonly status: number | null = null,
    /** version_mismatch の時、サーバーが最後に確定したversion */
    public readonly currentVersion: number | null = null,
  ) {
    super(`DECK_TRANSPORT_${kind.toUpperCase()}`);
    this.name = 'DeckTransportError';
  }
}

export interface DeckTransportDependencies {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

function requestHeaders(json = false, idempotencyKey?: string): Headers {
  const headers = new Headers({ [DECK_CLIENT_HEADER]: DECK_CLIENT_HEADER_VALUE });
  if (json) headers.set('Content-Type', 'application/json');
  if (idempotencyKey) headers.set('Idempotency-Key', idempotencyKey);
  return headers;
}

function safeFetchError(error: unknown): never {
  if (error instanceof DeckTransportError) throw error;
  throw new DeckTransportError('temporary');
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const declared = response.headers.get('Content-Length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_DECK_RESPONSE_BYTES)) {
    throw new DeckTransportError('protocol', response.status);
  }
  if (!response.body) throw new DeckTransportError('protocol', response.status);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_DECK_RESPONSE_BYTES) {
        await reader.cancel();
        throw new DeckTransportError('protocol', response.status);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof DeckTransportError) throw error;
    throw new DeckTransportError('temporary', response.status);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new DeckTransportError('protocol', response.status);
  }
}

function isOwnedCardEntry(value: unknown): value is OwnedCardEntry {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Record<string, unknown>).printingId === 'string' &&
    typeof (value as Record<string, unknown>).count === 'number'
  );
}

function parseOwnedCards(body: unknown): OwnedCardEntry[] | null {
  if (typeof body !== 'object' || body === null) return null;
  const v = body as Record<string, unknown>;
  if (v.type !== 'ownedCards' || !Array.isArray(v.cards)) return null;
  if (!v.cards.every(isOwnedCardEntry)) return null;
  return v.cards as OwnedCardEntry[];
}

function isSavedDeckSummary(value: unknown): value is SavedDeckSummary {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.deckId === 'string' &&
    typeof v.name === 'string' &&
    Array.isArray(v.characterPrintingIds) &&
    v.characterPrintingIds.every((id) => typeof id === 'string') &&
    Array.isArray(v.cardPrintingIds) &&
    v.cardPrintingIds.every((id) => typeof id === 'string') &&
    typeof v.formatId === 'string' &&
    typeof v.formatVersion === 'number' &&
    typeof v.version === 'number' &&
    typeof v.updatedAt === 'string'
  );
}

function parseSavedDecks(body: unknown): SavedDeckSummary[] | null {
  if (typeof body !== 'object' || body === null) return null;
  const v = body as Record<string, unknown>;
  if (v.type !== 'savedDecks' || !Array.isArray(v.decks)) return null;
  if (!v.decks.every(isSavedDeckSummary)) return null;
  return v.decks as SavedDeckSummary[];
}

interface SaveOutcome {
  deckId: string;
  version: number;
  updatedAt: string;
}

function parseSaveOutcome(body: unknown): SaveOutcome | null {
  if (typeof body !== 'object' || body === null) return null;
  const v = body as Record<string, unknown>;
  if (typeof v.deckId !== 'string' || typeof v.version !== 'number' || typeof v.updatedAt !== 'string') {
    return null;
  }
  return { deckId: v.deckId, version: v.version, updatedAt: v.updatedAt };
}

function classifySaveFailure(status: number, body: unknown): never {
  const errorCode =
    typeof body === 'object' && body !== null ? (body as Record<string, unknown>).error : undefined;
  if (status === 401) throw new DeckTransportError('session', status);
  if (status === 404) throw new DeckTransportError('not_found', status);
  if (status === 422 && errorCode === 'DECK_ILLEGAL') throw new DeckTransportError('illegal', status);
  if (status === 409 && errorCode === 'DECK_CARDS_NOT_OWNED') {
    throw new DeckTransportError('not_owned', status);
  }
  if (status === 409 && errorCode === 'DECK_VERSION_MISMATCH') {
    const version =
      typeof (body as Record<string, unknown>).version === 'number'
        ? ((body as Record<string, unknown>).version as number)
        : null;
    throw new DeckTransportError('version_mismatch', status, version);
  }
  if (status === 502 || status === 503 || status === 504) {
    throw new DeckTransportError('temporary', status);
  }
  throw new DeckTransportError('protocol', status);
}

export class BrowserDeckTransport {
  constructor(private readonly dependencies: DeckTransportDependencies) {}

  /** GET /me/cards: 所持カード一覧（session必須） */
  async listOwnedCards(signal?: AbortSignal): Promise<OwnedCardEntry[]> {
    let response: Response;
    try {
      response = await this.dependencies.fetch('/me/cards', {
        method: 'GET',
        headers: requestHeaders(),
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal,
      });
    } catch (error) {
      safeFetchError(error);
    }
    if (response.status !== 200) {
      const body = await readBoundedJson(response).catch(() => null);
      classifySaveFailure(response.status, body);
    }
    const parsed = parseOwnedCards(await readBoundedJson(response));
    if (!parsed) throw new DeckTransportError('protocol', response.status);
    return parsed;
  }

  /** GET /me/decks: 保存済みデッキ一覧（session必須） */
  async listDecks(signal?: AbortSignal): Promise<SavedDeckSummary[]> {
    let response: Response;
    try {
      response = await this.dependencies.fetch('/me/decks', {
        method: 'GET',
        headers: requestHeaders(),
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal,
      });
    } catch (error) {
      safeFetchError(error);
    }
    if (response.status !== 200) {
      const body = await readBoundedJson(response).catch(() => null);
      classifySaveFailure(response.status, body);
    }
    const parsed = parseSavedDecks(await readBoundedJson(response));
    if (!parsed) throw new DeckTransportError('protocol', response.status);
    return parsed;
  }

  /** POST /me/decks: 新規保存（idempotencyKeyの再送は同じ結果に収束する） */
  async createDeck(draft: SaveDeckDraft, idempotencyKey: string, signal?: AbortSignal): Promise<SaveOutcome> {
    let response: Response;
    try {
      response = await this.dependencies.fetch('/me/decks', {
        method: 'POST',
        headers: requestHeaders(true, idempotencyKey),
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        body: JSON.stringify(draft),
        signal,
      });
    } catch (error) {
      safeFetchError(error);
    }
    if (response.status !== 201) {
      const body = await readBoundedJson(response).catch(() => null);
      classifySaveFailure(response.status, body);
    }
    const parsed = parseSaveOutcome(await readBoundedJson(response));
    if (!parsed) throw new DeckTransportError('protocol', response.status);
    return parsed;
  }

  /** POST /me/decks/update: 既存デッキの改名・組み替え（楽観lock: expectedVersion） */
  async updateDeck(
    deckId: string,
    expectedVersion: number,
    draft: SaveDeckDraft,
    signal?: AbortSignal,
  ): Promise<SaveOutcome> {
    let response: Response;
    try {
      response = await this.dependencies.fetch('/me/decks/update', {
        method: 'POST',
        headers: requestHeaders(true),
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        body: JSON.stringify({ deckId, expectedVersion, ...draft }),
        signal,
      });
    } catch (error) {
      safeFetchError(error);
    }
    if (response.status !== 200) {
      const body = await readBoundedJson(response).catch(() => null);
      classifySaveFailure(response.status, body);
    }
    const parsed = parseSaveOutcome(await readBoundedJson(response));
    if (!parsed) throw new DeckTransportError('protocol', response.status);
    return parsed;
  }

  /** POST /me/decks/delete: 削除（再送しても安全。既に無ければ成功扱い） */
  async deleteDeck(deckId: string, expectedVersion: number, signal?: AbortSignal): Promise<void> {
    let response: Response;
    try {
      response = await this.dependencies.fetch('/me/decks/delete', {
        method: 'POST',
        headers: requestHeaders(true),
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        body: JSON.stringify({ deckId, expectedVersion }),
        signal,
      });
    } catch (error) {
      safeFetchError(error);
    }
    if (response.status !== 200) {
      const body = await readBoundedJson(response).catch(() => null);
      classifySaveFailure(response.status, body);
    }
  }
}

export function createBrowserDeckTransport(): BrowserDeckTransport {
  return new BrowserDeckTransport({ fetch: window.fetch.bind(window) });
}
