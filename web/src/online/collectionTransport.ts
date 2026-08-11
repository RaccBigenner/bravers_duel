/**
 * OLG-202 Web UI: 初回無償starterのカタログ取得と受け取り。
 * server/src/http/collectionController.ts の GET /collection/starters・POST /me/starter/claim を呼ぶ。
 *
 * matchTransport.ts と同じ流儀（依存性注入・レスポンスサイズ上限・エラー種別への分類）に揃える。
 */
export const COLLECTION_CLIENT_HEADER = 'X-Bravers-Duel-Client';
export const COLLECTION_CLIENT_HEADER_VALUE = 'web-v1';
const MAX_COLLECTION_RESPONSE_BYTES = 64 * 1024;

export interface StarterCatalogEntry {
  starterId: string;
  version: number;
  nameKey: string;
  name: string;
  playstyle: string;
  summary: string;
  contents: { printingId: string; count: number }[];
}

export interface StarterClaimResult {
  starterId: string;
  instanceIds: string[];
}

export type CollectionTransportErrorKind =
  | 'session'
  | 'not_found'
  | 'not_released'
  | 'already_claimed'
  | 'temporary'
  | 'protocol';

export class CollectionTransportError extends Error {
  constructor(
    public readonly kind: CollectionTransportErrorKind,
    public readonly status: number | null = null,
    /** already_claimed の時、既に受け取り済みのstarterId */
    public readonly claimedStarterId: string | null = null,
  ) {
    super(`COLLECTION_TRANSPORT_${kind.toUpperCase()}`);
    this.name = 'CollectionTransportError';
  }
}

export interface CollectionTransportDependencies {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

function requestHeaders(json = false): Headers {
  const headers = new Headers({ [COLLECTION_CLIENT_HEADER]: COLLECTION_CLIENT_HEADER_VALUE });
  if (json) headers.set('Content-Type', 'application/json');
  return headers;
}

function safeFetchError(error: unknown): never {
  if (error instanceof CollectionTransportError) throw error;
  throw new CollectionTransportError('temporary');
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const declared = response.headers.get('Content-Length');
  if (
    declared !== null &&
    (!/^\d+$/.test(declared) || Number(declared) > MAX_COLLECTION_RESPONSE_BYTES)
  ) {
    throw new CollectionTransportError('protocol', response.status);
  }
  if (!response.body) throw new CollectionTransportError('protocol', response.status);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_COLLECTION_RESPONSE_BYTES) {
        await reader.cancel();
        throw new CollectionTransportError('protocol', response.status);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof CollectionTransportError) throw error;
    throw new CollectionTransportError('temporary', response.status);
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
    throw new CollectionTransportError('protocol', response.status);
  }
}

function isContentEntry(value: unknown): value is { printingId: string; count: number } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Record<string, unknown>).printingId === 'string' &&
    typeof (value as Record<string, unknown>).count === 'number'
  );
}

function isStarterEntry(value: unknown): value is StarterCatalogEntry {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.starterId === 'string' &&
    typeof v.version === 'number' &&
    typeof v.nameKey === 'string' &&
    typeof v.name === 'string' &&
    typeof v.playstyle === 'string' &&
    typeof v.summary === 'string' &&
    Array.isArray(v.contents) &&
    v.contents.every(isContentEntry)
  );
}

function parseCatalog(body: unknown): StarterCatalogEntry[] | null {
  if (typeof body !== 'object' || body === null) return null;
  const v = body as Record<string, unknown>;
  if (v.type !== 'starterCatalog' || !Array.isArray(v.starters)) return null;
  if (!v.starters.every(isStarterEntry)) return null;
  return v.starters as StarterCatalogEntry[];
}

function parseClaimResult(body: unknown): StarterClaimResult | null {
  if (typeof body !== 'object' || body === null) return null;
  const v = body as Record<string, unknown>;
  if (typeof v.starterId !== 'string' || !Array.isArray(v.instanceIds)) return null;
  if (!v.instanceIds.every((id) => typeof id === 'string')) return null;
  return { starterId: v.starterId, instanceIds: v.instanceIds as string[] };
}

function classifyClaimFailure(status: number, body: unknown): never {
  const errorCode =
    typeof body === 'object' && body !== null
      ? (body as Record<string, unknown>).error
      : undefined;
  if (status === 401) throw new CollectionTransportError('session', status);
  if (status === 404) throw new CollectionTransportError('not_found', status);
  if (status === 403) throw new CollectionTransportError('not_released', status);
  if (status === 409 && errorCode === 'STARTER_ALREADY_CLAIMED') {
    const claimedStarterId =
      typeof (body as Record<string, unknown>).claimedStarterId === 'string'
        ? ((body as Record<string, unknown>).claimedStarterId as string)
        : null;
    throw new CollectionTransportError('already_claimed', status, claimedStarterId);
  }
  if (status === 502 || status === 503 || status === 504) {
    throw new CollectionTransportError('temporary', status);
  }
  throw new CollectionTransportError('protocol', status);
}

export class BrowserCollectionTransport {
  constructor(private readonly dependencies: CollectionTransportDependencies) {}

  /** GET /collection/starters: 誰でも見られるカタログ（session不要） */
  async starterCatalog(signal?: AbortSignal): Promise<StarterCatalogEntry[]> {
    let response: Response;
    try {
      response = await this.dependencies.fetch('/collection/starters', {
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
      if (response.status === 502 || response.status === 503 || response.status === 504) {
        throw new CollectionTransportError('temporary', response.status);
      }
      throw new CollectionTransportError('protocol', response.status);
    }
    const parsed = parseCatalog(await readBoundedJson(response));
    if (!parsed) throw new CollectionTransportError('protocol', response.status);
    return parsed;
  }

  /** POST /me/starter/claim: 1アカウント1回だけ通る（session必須） */
  async claimStarter(starterId: string, signal?: AbortSignal): Promise<StarterClaimResult> {
    let response: Response;
    try {
      response = await this.dependencies.fetch('/me/starter/claim', {
        method: 'POST',
        headers: requestHeaders(true),
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        body: JSON.stringify({ starterId }),
        signal,
      });
    } catch (error) {
      safeFetchError(error);
    }
    if (response.status !== 201) {
      const body = await readBoundedJson(response).catch(() => null);
      classifyClaimFailure(response.status, body);
    }
    const parsed = parseClaimResult(await readBoundedJson(response));
    if (!parsed) throw new CollectionTransportError('protocol', response.status);
    return parsed;
  }
}

export function createBrowserCollectionTransport(): BrowserCollectionTransport {
  return new BrowserCollectionTransport({ fetch: window.fetch.bind(window) });
}
