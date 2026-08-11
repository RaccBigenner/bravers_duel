import { describe, expect, it } from 'vitest';
import {
  BrowserCollectionTransport,
  COLLECTION_CLIENT_HEADER,
  COLLECTION_CLIENT_HEADER_VALUE,
  CollectionTransportError,
} from '../src/online/collectionTransport';

function catalogBody() {
  return {
    type: 'starterCatalog',
    starters: [
      {
        starterId: 'STARTER_SLASH',
        version: 1,
        nameKey: 'starter.slash.name',
        name: '剣聖の一閃',
        playstyle: '攻め',
        summary: '斬の札を続けて撃つ',
        contents: [{ printingId: '1-A001-C', count: 3 }],
      },
    ],
  };
}

describe('OLG-202 collectionTransport', () => {
  it('same-origin GETでカタログを取得しヘッダーを付与する', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({ input: String(input), init });
      return new Response(JSON.stringify(catalogBody()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const transport = new BrowserCollectionTransport({ fetch });

    const starters = await transport.starterCatalog();

    expect(starters).toEqual(catalogBody().starters);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toBe('/collection/starters');
    expect(calls[0]?.init).toMatchObject({ method: 'GET', credentials: 'same-origin', cache: 'no-store' });
    expect(new Headers(calls[0]?.init.headers).get(COLLECTION_CLIENT_HEADER)).toBe(
      COLLECTION_CLIENT_HEADER_VALUE,
    );
  });

  it('starters:[]でも例外にせず空配列を返す（呼び出し側がempty状態を判断する）', async () => {
    const transport = new BrowserCollectionTransport({
      fetch: async () =>
        new Response(JSON.stringify({ type: 'starterCatalog', starters: [] }), { status: 200 }),
    });
    await expect(transport.starterCatalog()).resolves.toEqual([]);
  });

  it('カタログの503/malformedをtemporary/protocolに分類する', async () => {
    const responses = [
      new Response('{}', { status: 503 }),
      new Response('not json', { status: 200 }),
      new Response(JSON.stringify({ type: 'wrong' }), { status: 200 }),
    ];
    const transport = new BrowserCollectionTransport({ fetch: async () => responses.shift()! });
    await expect(transport.starterCatalog()).rejects.toMatchObject({ kind: 'temporary', status: 503 });
    await expect(transport.starterCatalog()).rejects.toMatchObject({ kind: 'protocol' });
    await expect(transport.starterCatalog()).rejects.toMatchObject({ kind: 'protocol', status: 200 });
  });

  it('claimStarterはPOSTでJSON bodyを送り、201をStarterClaimResultへ変換する', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({ input: String(input), init });
      return new Response(JSON.stringify({ starterId: 'STARTER_SLASH', instanceIds: ['a', 'b'] }), {
        status: 201,
      });
    };
    const transport = new BrowserCollectionTransport({ fetch });

    const result = await transport.claimStarter('STARTER_SLASH');

    expect(result).toEqual({ starterId: 'STARTER_SLASH', instanceIds: ['a', 'b'] });
    expect(calls[0]?.input).toBe('/me/starter/claim');
    expect(calls[0]?.init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
    expect(calls[0]?.init.body).toBe(JSON.stringify({ starterId: 'STARTER_SLASH' }));
    expect(new Headers(calls[0]?.init.headers).get('Content-Type')).toBe('application/json');
  });

  it('claimStarterの401/404/403/409/503を種別ごとに分類する（claimedStarterIdも保持）', async () => {
    const responses = [
      new Response('{}', { status: 401 }),
      new Response('{}', { status: 404 }),
      new Response('{}', { status: 403 }),
      new Response(
        JSON.stringify({ error: 'STARTER_ALREADY_CLAIMED', claimedStarterId: 'STARTER_CHOIR' }),
        { status: 409 },
      ),
      new Response('{}', { status: 503 }),
      new Response('not json', { status: 500 }),
    ];
    const transport = new BrowserCollectionTransport({ fetch: async () => responses.shift()! });
    const claim = () => transport.claimStarter('STARTER_SLASH');

    await expect(claim()).rejects.toMatchObject({ kind: 'session', status: 401 });
    await expect(claim()).rejects.toMatchObject({ kind: 'not_found', status: 404 });
    await expect(claim()).rejects.toMatchObject({ kind: 'not_released', status: 403 });
    await expect(claim()).rejects.toMatchObject({
      kind: 'already_claimed',
      status: 409,
      claimedStarterId: 'STARTER_CHOIR',
    });
    await expect(claim()).rejects.toMatchObject({ kind: 'temporary', status: 503 });
    await expect(claim()).rejects.toMatchObject({ kind: 'protocol', status: 500 });
  });

  it('fetch自体が失敗したらtemporaryへ丸める（秘密情報を含む例外を漏らさない）', async () => {
    const transport = new BrowserCollectionTransport({
      fetch: async () => {
        throw new Error('network down: leaked-secret-token');
      },
    });
    await expect(transport.starterCatalog()).rejects.toBeInstanceOf(CollectionTransportError);
    await expect(transport.starterCatalog()).rejects.toMatchObject({ kind: 'temporary' });
  });
});
