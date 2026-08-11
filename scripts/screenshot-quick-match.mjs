// OLG-402/OLG-403: クイック対戦（待ち行列）画面の見た目確認用スクリーンショット。
// 実サーバーを起動せず、/me/active-match と /queue/join・/queue/status だけをplaywrightで
// mockし、ビルド済みdistをそのまま表示する（Docker/Supabaseスタック不要の軽量チェック）。
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const BASE_URL = process.argv[2] ?? 'http://localhost:4321/';
const OUT_DIR = path.resolve('screenshots');
mkdirSync(OUT_DIR, { recursive: true });

const WAITING_RESPONSE = { type: 'queue', state: 'waiting', matchId: null, seat: null };
const MATCHED_RESPONSE = {
  type: 'queue',
  state: 'matched',
  matchId: 'pvp-11111111-1111-4111-8111-111111111111',
  seat: 'first',
};
const STATUS_NONE_RESPONSE = { type: 'queueStatus', presence: 'none' };
const STATUS_AVAILABLE_RESPONSE = { type: 'queueStatus', presence: 'available' };

async function withMocks(page, joinResponse, statusResponse) {
  await page.route('**/me/active-match', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ type: 'activeMatch', match: null }) }),
  );
  await page.route('**/queue/join', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(joinResponse) }),
  );
  await page.route('**/queue/status', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(statusResponse) }),
  );
  await page.route('**/queue/cancel', (route) => route.fulfill({ status: 204, body: '' }));
}

async function shootAt(browser, viewport, name, joinResponse, statusResponse, waitText) {
  const page = await browser.newPage({ viewport });
  await withMocks(page, joinResponse, statusResponse);
  await page.goto(BASE_URL, { waitUntil: 'networkidle' });
  await page.click('button:has-text("クイック対戦")');
  await page.waitForSelector(`text=${waitText}`);
  await page.screenshot({ path: path.join(OUT_DIR, name) });
  await page.close();
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    // waiting系はOLG-403のpresence:none表示（「待機者なし」）も一緒に確認できる。
    await shootAt(browser, { width: 375, height: 812 }, 'olg-402-quick-match-waiting-mobile-375.png', WAITING_RESPONSE, STATUS_NONE_RESPONSE, '待機者なし');
    await shootAt(browser, { width: 1280, height: 800 }, 'olg-402-quick-match-waiting-desktop-1280.png', WAITING_RESPONSE, STATUS_NONE_RESPONSE, '待機者なし');
    await shootAt(browser, { width: 375, height: 812 }, 'olg-402-quick-match-matched-mobile-375.png', MATCHED_RESPONSE, STATUS_NONE_RESPONSE, '対戦相手が見つかりました');
    await shootAt(browser, { width: 375, height: 812 }, 'olg-403-quick-match-presence-available-mobile-375.png', WAITING_RESPONSE, STATUS_AVAILABLE_RESPONSE, '相手が待機中');
    await shootAt(browser, { width: 1280, height: 800 }, 'olg-403-quick-match-presence-available-desktop-1280.png', WAITING_RESPONSE, STATUS_AVAILABLE_RESPONSE, '相手が待機中');

    console.log('OK: screenshots written to', OUT_DIR);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('NG:', err);
  process.exitCode = 1;
});
