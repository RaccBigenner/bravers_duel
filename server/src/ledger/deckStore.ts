/**
 * OLG-207: 所持カード一覧・保存デッキのRPCクライアント。
 *
 * server/src/ledger/ownershipBpLedgerStore.tsと同じ構造(#rpc・validator・response guard)を
 * saved_deck/list_owned_cardsドメインへ適用する。card_instance/bp_*の追記型台帳とは
 * 別のドメインのため、あえてOwnershipBpLedgerStoreへは混ぜず独立したstoreにする。
 */
import { createDeadlineFetch } from '../http/deadlineFetch';
import { assertSessionStoreCredential, type SessionStoreCredential } from '../auth/supabaseSessionStore';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PRINTING_ID_PATTERN = /^[1-9][0-9]*-[A-Z][0-9]{3}-[A-Z]{1,3}$/;
const FORMAT_ID_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const MAX_RPC_RESPONSE_LENGTH = 65_536;
const MAX_CHARACTER_SLOTS = 3;
const MAX_DECK_CARDS = 60;
const MAX_DECK_NAME_LENGTH = 40;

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

export interface CreateSavedDeckInput {
  deckId: string;
  accountId: string;
  name: string;
  characterPrintingIds: string[];
  cardPrintingIds: string[];
  formatId: string;
  formatVersion: number;
  referenceId: string;
}

export type CreateSavedDeckResult = {
  outcome: 'created' | 'replay';
  deckId: string;
  version: number;
  updatedAt: string;
};

export interface UpdateSavedDeckInput {
  deckId: string;
  accountId: string;
  expectedVersion: number;
  name: string;
  characterPrintingIds: string[];
  cardPrintingIds: string[];
  formatId: string;
  formatVersion: number;
}

export type UpdateSavedDeckResult =
  | { outcome: 'updated' | 'replay'; deckId: string; version: number; updatedAt: string }
  | { outcome: 'not_found' }
  | { outcome: 'version_mismatch'; version: number };

export interface DeleteSavedDeckInput {
  deckId: string;
  accountId: string;
  expectedVersion: number;
}

export type DeleteSavedDeckResult =
  | { outcome: 'deleted' | 'replay' }
  | { outcome: 'version_mismatch'; version: number };

export interface DeckStore {
  listOwnedCards(accountId: string): Promise<OwnedCardEntry[]>;
  listSavedDecks(accountId: string): Promise<SavedDeckSummary[]>;
  createSavedDeck(input: CreateSavedDeckInput): Promise<CreateSavedDeckResult>;
  updateSavedDeck(input: UpdateSavedDeckInput): Promise<UpdateSavedDeckResult>;
  deleteSavedDeck(input: DeleteSavedDeckInput): Promise<DeleteSavedDeckResult>;
}

export type DeckStoreErrorCode =
  | 'DECK_STORE_CONFIG_INVALID'
  | 'DECK_STORE_UNAVAILABLE'
  | 'DECK_STORE_RESPONSE_INVALID';

export class DeckStoreError extends Error {
  constructor(public readonly code: DeckStoreErrorCode) {
    super(code);
    this.name = 'DeckStoreError';
  }
}

interface DeckStoreDependencies {
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function uuid(value: string): string {
  if (!UUID_PATTERN.test(value)) throw new DeckStoreError('DECK_STORE_CONFIG_INVALID');
  return value;
}

function deckName(value: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_DECK_NAME_LENGTH) {
    throw new DeckStoreError('DECK_STORE_CONFIG_INVALID');
  }
  return value;
}

function printingIdArray(value: string[], max: number): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > max) {
    throw new DeckStoreError('DECK_STORE_CONFIG_INVALID');
  }
  return value.map((entry) => {
    if (typeof entry !== 'string' || !PRINTING_ID_PATTERN.test(entry)) {
      throw new DeckStoreError('DECK_STORE_CONFIG_INVALID');
    }
    return entry;
  });
}

function formatId(value: string): string {
  if (!FORMAT_ID_PATTERN.test(value)) throw new DeckStoreError('DECK_STORE_CONFIG_INVALID');
  return value;
}

function positiveInteger(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new DeckStoreError('DECK_STORE_CONFIG_INVALID');
  }
  return value;
}

function boundedText(value: string, max: number): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > max) {
    throw new DeckStoreError('DECK_STORE_CONFIG_INVALID');
  }
  return value;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DeckStoreError('DECK_STORE_RESPONSE_INVALID');
  }
  return value as Record<string, unknown>;
}

function responseUuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new DeckStoreError('DECK_STORE_RESPONSE_INVALID');
  }
  return value;
}

function responsePositiveInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new DeckStoreError('DECK_STORE_RESPONSE_INVALID');
  }
  return Number(value);
}

function responseIsoTimestamp(value: unknown): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new DeckStoreError('DECK_STORE_RESPONSE_INVALID');
  }
  return value;
}

function responseDeckName(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_DECK_NAME_LENGTH) {
    throw new DeckStoreError('DECK_STORE_RESPONSE_INVALID');
  }
  return value;
}

function responsePrintingIdArray(value: unknown, max: number): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > max) {
    throw new DeckStoreError('DECK_STORE_RESPONSE_INVALID');
  }
  return value.map((entry) => {
    if (typeof entry !== 'string' || !PRINTING_ID_PATTERN.test(entry)) {
      throw new DeckStoreError('DECK_STORE_RESPONSE_INVALID');
    }
    return entry;
  });
}

function responseFormatId(value: unknown): string {
  if (typeof value !== 'string' || !FORMAT_ID_PATTERN.test(value)) {
    throw new DeckStoreError('DECK_STORE_RESPONSE_INVALID');
  }
  return value;
}

function responseOwnedCardArray(value: unknown): OwnedCardEntry[] {
  if (!Array.isArray(value)) throw new DeckStoreError('DECK_STORE_RESPONSE_INVALID');
  return value.map((entry) => {
    const row = object(entry);
    if (typeof row.printing_id !== 'string' || !PRINTING_ID_PATTERN.test(row.printing_id)) {
      throw new DeckStoreError('DECK_STORE_RESPONSE_INVALID');
    }
    if (!Number.isSafeInteger(row.count) || Number(row.count) < 1) {
      throw new DeckStoreError('DECK_STORE_RESPONSE_INVALID');
    }
    return { printingId: row.printing_id, count: Number(row.count) };
  });
}

function responseSavedDeckArray(value: unknown): SavedDeckSummary[] {
  if (!Array.isArray(value)) throw new DeckStoreError('DECK_STORE_RESPONSE_INVALID');
  return value.map((entry) => {
    const row = object(entry);
    return {
      deckId: responseUuid(row.deck_id),
      name: responseDeckName(row.name),
      characterPrintingIds: responsePrintingIdArray(row.character_printing_ids, MAX_CHARACTER_SLOTS),
      cardPrintingIds: responsePrintingIdArray(row.card_printing_ids, MAX_DECK_CARDS),
      formatId: responseFormatId(row.format_id),
      formatVersion: responsePositiveInteger(row.format_version),
      version: responsePositiveInteger(row.version),
      updatedAt: responseIsoTimestamp(row.updated_at),
    };
  });
}

export class SupabaseDeckStore implements DeckStore {
  readonly #baseUrl: string;
  readonly #secretKey: string;
  readonly #fetch: typeof fetch;

  constructor(credential: SessionStoreCredential, dependencies: DeckStoreDependencies = {}) {
    try {
      assertSessionStoreCredential(credential);
    } catch {
      throw new DeckStoreError('DECK_STORE_CONFIG_INVALID');
    }
    this.#baseUrl = credential.supabaseUrl.replace(/\/$/u, '');
    this.#secretKey = credential.secretKey;
    try {
      this.#fetch = createDeadlineFetch(dependencies.fetch ?? fetch, {
        timeoutMs: dependencies.timeoutMs ?? 10_000,
        signal: dependencies.signal,
      });
    } catch {
      throw new DeckStoreError('DECK_STORE_CONFIG_INVALID');
    }
  }

  async #rpc(name: string, body: Record<string, unknown>): Promise<unknown> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          apikey: this.#secretKey,
          Authorization: `Bearer ${this.#secretKey}`,
        },
        body: JSON.stringify(body),
      });
    } catch {
      throw new DeckStoreError('DECK_STORE_UNAVAILABLE');
    }

    const declaredLength = Number(response.headers.get('Content-Length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RPC_RESPONSE_LENGTH) {
      throw new DeckStoreError('DECK_STORE_RESPONSE_INVALID');
    }
    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new DeckStoreError('DECK_STORE_UNAVAILABLE');
    }
    if (!response.ok) throw new DeckStoreError('DECK_STORE_UNAVAILABLE');
    if (text.length > MAX_RPC_RESPONSE_LENGTH) {
      throw new DeckStoreError('DECK_STORE_RESPONSE_INVALID');
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new DeckStoreError('DECK_STORE_RESPONSE_INVALID');
    }
  }

  async listOwnedCards(accountId: string): Promise<OwnedCardEntry[]> {
    const value = await this.#rpc('list_owned_cards', { p_account_id: uuid(accountId) });
    return responseOwnedCardArray(value);
  }

  async listSavedDecks(accountId: string): Promise<SavedDeckSummary[]> {
    const value = await this.#rpc('list_saved_decks', { p_account_id: uuid(accountId) });
    return responseSavedDeckArray(value);
  }

  async createSavedDeck(input: CreateSavedDeckInput): Promise<CreateSavedDeckResult> {
    const value = object(
      await this.#rpc('create_saved_deck', {
        p_deck_id: uuid(input.deckId),
        p_account_id: uuid(input.accountId),
        p_name: deckName(input.name),
        p_character_printing_ids: printingIdArray(input.characterPrintingIds, MAX_CHARACTER_SLOTS),
        p_card_printing_ids: printingIdArray(input.cardPrintingIds, MAX_DECK_CARDS),
        p_format_id: formatId(input.formatId),
        p_format_version: positiveInteger(input.formatVersion),
        p_reference_id: boundedText(input.referenceId, 128),
      }),
    );
    if (value.state !== 'created' && value.state !== 'replay') {
      throw new DeckStoreError('DECK_STORE_RESPONSE_INVALID');
    }
    return {
      outcome: value.state,
      deckId: responseUuid(value.deck_id),
      version: responsePositiveInteger(value.version),
      updatedAt: responseIsoTimestamp(value.updated_at),
    };
  }

  async updateSavedDeck(input: UpdateSavedDeckInput): Promise<UpdateSavedDeckResult> {
    const value = object(
      await this.#rpc('update_saved_deck', {
        p_deck_id: uuid(input.deckId),
        p_account_id: uuid(input.accountId),
        p_expected_version: positiveInteger(input.expectedVersion),
        p_name: deckName(input.name),
        p_character_printing_ids: printingIdArray(input.characterPrintingIds, MAX_CHARACTER_SLOTS),
        p_card_printing_ids: printingIdArray(input.cardPrintingIds, MAX_DECK_CARDS),
        p_format_id: formatId(input.formatId),
        p_format_version: positiveInteger(input.formatVersion),
      }),
    );
    if (value.state === 'not_found') return { outcome: 'not_found' };
    if (value.state === 'version_mismatch') {
      return { outcome: 'version_mismatch', version: responsePositiveInteger(value.version) };
    }
    if (value.state !== 'updated' && value.state !== 'replay') {
      throw new DeckStoreError('DECK_STORE_RESPONSE_INVALID');
    }
    return {
      outcome: value.state,
      deckId: responseUuid(value.deck_id),
      version: responsePositiveInteger(value.version),
      updatedAt: responseIsoTimestamp(value.updated_at),
    };
  }

  async deleteSavedDeck(input: DeleteSavedDeckInput): Promise<DeleteSavedDeckResult> {
    const value = object(
      await this.#rpc('delete_saved_deck', {
        p_deck_id: uuid(input.deckId),
        p_account_id: uuid(input.accountId),
        p_expected_version: positiveInteger(input.expectedVersion),
      }),
    );
    if (value.state === 'version_mismatch') {
      return { outcome: 'version_mismatch', version: responsePositiveInteger(value.version) };
    }
    if (value.state !== 'deleted' && value.state !== 'replay') {
      throw new DeckStoreError('DECK_STORE_RESPONSE_INVALID');
    }
    return { outcome: value.state };
  }
}
