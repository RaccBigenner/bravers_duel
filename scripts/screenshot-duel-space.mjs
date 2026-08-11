// OLG-400: デュエルスペース画面の見た目確認用スクリーンショット。
// 実サーバーを起動せず、/me/active-match と /duelspace/enter だけをplaywrightでmockし、
// ビルド済みdistをそのまま表示する（Docker/Supabaseスタック不要の軽量チェック）。
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const BASE_URL = process.argv[2] ?? 'http://localhost:4321/';
const OUT_DIR = path.resolve('screenshots');
mkdirSync(OUT_DIR, { recursive: true });

const DUEL_SPACE_RESPONSE = {
  type: 'duelSpace',
  updatedAtEpochMs: Date.parse('2026-08-11T12:00:00Z'),
  actors: [
    { actorId: 'npc-slash', actorKind: 'npc', displayName: '剣聖の一閃', portraitKey: '1-A003-USR', status: 'open', interactions: ['battle'] },
    { actorId: 'npc-frost', actorKind: 'npc', displayName: '氷獄の女王', portraitKey: '1-A008-SSR', status: 'open', interactions: ['battle'] },
    { actorId: 'npc-choir', actorKind: 'npc', displayName: '聖歌隊', portraitKey: '1-A019-R', status: 'open', interactions: ['battle'] },
    { actorId: 'npc-spear', actorKind: 'npc', displayName: '槍衾の陣', portraitKey: '1-A011-SR', status: 'open', interactions: ['battle'] },
    { actorId: 'player-a1b2c3d4', actorKind: 'player', displayName: 'しろたぬきの42', portraitKey: 'player', status: 'open', interactions: [] },
    { actorId: 'player-9f8e7d6c', actorKind: 'player', displayName: 'あおぎつねの17', portraitKey: 'player', status: 'open', interactions: [] },
  ],
};

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.route('**/me/active-match', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ type: 'activeMatch', match: null }) }),
    );
    await page.route('**/duelspace/enter', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(DUEL_SPACE_RESPONSE) }),
    );
    await page.route('**/duelspace/leave', (route) => route.fulfill({ status: 204, body: '' }));

    await page.goto(BASE_URL, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=デュエルスペース');
    await page.screenshot({ path: path.join(OUT_DIR, 'olg-400-home-mobile-390.png') });

    await page.click('button:has-text("デュエルスペース")');
    await page.waitForSelector('text=剣聖の一閃');
    await page.waitForSelector('text=しろたぬきの42');
    await page.screenshot({ path: path.join(OUT_DIR, 'olg-400-duel-space-mobile-390.png') });

    const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await desktop.route('**/me/active-match', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ type: 'activeMatch', match: null }) }),
    );
    await desktop.route('**/duelspace/enter', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(DUEL_SPACE_RESPONSE) }),
    );
    await desktop.route('**/duelspace/leave', (route) => route.fulfill({ status: 204, body: '' }));
    await desktop.goto(BASE_URL, { waitUntil: 'networkidle' });
    await desktop.click('button:has-text("デュエルスペース")');
    await desktop.waitForSelector('text=剣聖の一閃');
    await desktop.screenshot({ path: path.join(OUT_DIR, 'olg-400-duel-space-desktop-1280.png') });

    console.log('OK: screenshots written to', OUT_DIR);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('NG:', err);
  process.exitCode = 1;
});
