// OLG-211: NPCシングルカード店（買う/売る画面）の見た目確認用スクリーンショット。
// 実サーバーを起動せず、/me/active-match・/me/cards・/me/cards/buy・/me/cards/sellだけを
// playwrightでmockし、ビルド済みdistをそのまま表示する（screenshot-quick-match.mjsと同じ軽量チェック）。
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const BASE_URL = process.argv[2] ?? 'http://localhost:4321/';
const OUT_DIR = path.resolve('screenshots');
mkdirSync(OUT_DIR, { recursive: true });

// 1-A029-C相当（Cレア）を1枚所持している想定。他は0枚。
const OWNED_RESPONSE = {
  type: 'ownedCards',
  cards: [{ printingId: '1-A029-C', count: 1 }],
};
const BUY_RESPONSE = { instanceId: 'i-buy-demo', priceBp: 15, balanceAfter: 985 };
const NO_STOCK_RESPONSE = { error: 'NPC_MARKET_NO_STOCK' };

async function withMocks(page, buyStatus = 200, buyBody = BUY_RESPONSE) {
  await page.route('**/me/active-match', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ type: 'activeMatch', match: null }) }),
  );
  await page.route('**/me/cards', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(OWNED_RESPONSE) });
  });
  await page.route('**/me/cards/buy', (route) =>
    route.fulfill({ status: buyStatus, contentType: 'application/json', body: JSON.stringify(buyBody) }),
  );
  await page.route('**/me/cards/sell', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(BUY_RESPONSE) }),
  );
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    // 一覧画面（モバイル/デスクトップ）
    const mobile = await browser.newPage({ viewport: { width: 375, height: 812 } });
    await withMocks(mobile);
    await mobile.goto(BASE_URL, { waitUntil: 'load' });
    await mobile.click('button:has-text("NPCシングルカード店")');
    await mobile.waitForSelector('h1:has-text("NPCシングルカード店")');
    await mobile.waitForSelector('text=所持: 1 枚'); // GET /me/cardsの反映待ち
    await mobile.screenshot({ path: path.join(OUT_DIR, 'olg-211-shop-list-mobile-375.png') });

    // 購入確認ダイアログ
    await mobile.locator('button:has-text("買う")').first().click();
    await mobile.waitForSelector('text=購入しますか？');
    await mobile.screenshot({ path: path.join(OUT_DIR, 'olg-211-shop-confirm-mobile-375.png') });

    // 購入成功
    await mobile.click('button:has-text("購入する")');
    await mobile.waitForSelector('text=購入しました');
    await mobile.screenshot({ path: path.join(OUT_DIR, 'olg-211-shop-success-mobile-375.png') });
    await mobile.close();

    // 在庫不足エラー
    const errPage = await browser.newPage({ viewport: { width: 375, height: 812 } });
    await withMocks(errPage, 409, NO_STOCK_RESPONSE);
    await errPage.goto(BASE_URL, { waitUntil: 'load' });
    await errPage.click('button:has-text("NPCシングルカード店")');
    await errPage.waitForSelector('text=所持: 1 枚');
    await errPage.locator('button:has-text("買う")').first().click();
    await errPage.click('button:has-text("購入する")');
    await errPage.waitForSelector('text=在庫不足・カード買取中');
    await errPage.screenshot({ path: path.join(OUT_DIR, 'olg-211-shop-no-stock-error-mobile-375.png') });
    await errPage.close();

    // デスクトップ幅の一覧
    const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await withMocks(desktop);
    await desktop.goto(BASE_URL, { waitUntil: 'load' });
    await desktop.click('button:has-text("NPCシングルカード店")');
    await desktop.waitForSelector('text=所持: 1 枚');
    await desktop.screenshot({ path: path.join(OUT_DIR, 'olg-211-shop-list-desktop-1280.png') });
    await desktop.close();

    console.log('OK: screenshots written to', OUT_DIR);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('NG:', err);
  process.exitCode = 1;
});
