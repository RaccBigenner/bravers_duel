/**
 * 画面確認・スクリーンショット用のプレビュー（RecoveryPreview.tsx と同じ狙い）。
 * 実サーバーを起動しなくても、`?__starter_preview=list|empty|error` で
 * StarterSelect の主要な状態を再現できる。本番ビルドには出ない(`import.meta.env.DEV`限定)。
 */
import type {
  BrowserCollectionTransport,
  StarterCatalogEntry,
  StarterClaimResult,
} from './collectionTransport';
import { CollectionTransportError } from './collectionTransport';
import { StarterSelect } from '../pages/StarterSelect';

function fixtureStarters(): StarterCatalogEntry[] {
  return [
    {
      starterId: 'STARTER_SLASH',
      version: 1,
      nameKey: 'starter.slash.name',
      name: '剣聖の一閃',
      playstyle: '攻め',
      summary: '斬の札を続けて撃ち、最後に大技で押し切る。いちばん分かりやすい攻め方',
      contents: [
        { printingId: '1-A003-USR', count: 1 },
        { printingId: '1-A010-SR', count: 1 },
        { printingId: '1-A019-R', count: 1 },
        { printingId: '1-A026-SR', count: 1 },
        { printingId: '1-A030-C', count: 4 },
      ],
    },
    {
      starterId: 'STARTER_CHOIR',
      version: 1,
      nameKey: 'starter.choir.name',
      name: '聖歌隊',
      playstyle: '守り',
      summary: '回復と復活で耐えながら、相手が息切れしたところを押し返す',
      contents: [
        { printingId: '1-A004-USR', count: 1 },
        { printingId: '1-A008-SSR', count: 1 },
        { printingId: '1-A015-SR', count: 1 },
        { printingId: '1-A031-C', count: 4 },
      ],
    },
    {
      starterId: 'STARTER_FROST',
      version: 1,
      nameKey: 'starter.frost.name',
      name: '氷獄の女王',
      playstyle: '妨害',
      summary: '味方に氷を配って守りを固め、相手の動きを止めて勝つ',
      contents: [
        { printingId: '1-A025-SR', count: 1 },
        { printingId: '1-A029-C', count: 3 },
      ],
    },
  ];
}

function fakeTransport(mode: 'list' | 'empty' | 'error'): Pick<
  BrowserCollectionTransport,
  'starterCatalog' | 'claimStarter'
> {
  return {
    async starterCatalog() {
      if (mode === 'error') throw new CollectionTransportError('temporary', 503);
      if (mode === 'empty') return [];
      return fixtureStarters();
    },
    async claimStarter(starterId: string): Promise<StarterClaimResult> {
      return { starterId, instanceIds: ['preview-1', 'preview-2', 'preview-3', 'preview-4', 'preview-5', 'preview-6', 'preview-7', 'preview-8'] };
    },
  };
}

export function StarterSelectPreview({ mode }: { mode: 'list' | 'empty' | 'error' }) {
  return (
    <StarterSelect onBack={() => undefined} transport={fakeTransport(mode)} />
  );
}
