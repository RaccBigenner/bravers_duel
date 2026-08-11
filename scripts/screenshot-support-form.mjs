// OLG-406: 問い合わせ・意見フォームの見た目確認用スクリーンショット。
// 実サーバーを起動せず、/me/active-match と /support/ticket だけをplaywrightでmockし、
// ビルド済みdistをそのまま表示する（screenshot-quick-match.mjsと同じ軽量チェック）。
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const BASE_URL = process.argv[2] ?? 'http://localhost:4321/';
const OUT_DIR = path.resolve('screenshots');
mkdirSync(OUT_DIR, { recursive: true });

const SUCCESS_RESPONSE = {
  type: 'supportTicket',
  receiptId: 'SUP-20260811-034271',
  kind: 'response_required',
};

async function withMocks(page) {
  await page.route('**/me/active-match', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ type: 'activeMatch', match: null }) }),
  );
  await page.route('**/support/ticket', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(SUCCESS_RESPONSE) }),
  );
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    const mobile = await browser.newPage({ viewport: { width: 375, height: 812 } });
    await withMocks(mobile);
    await mobile.goto(BASE_URL, { waitUntil: 'networkidle' });
    await mobile.click('button:has-text("お問い合わせ・ご意見")');
    await mobile.waitForSelector('h1:has-text("お問い合わせ・ご意見")');
    await mobile.screenshot({ path: path.join(OUT_DIR, 'olg-406-support-form-empty-mobile-375.png') });

    await mobile.selectOption('select', 'bug');
    await mobile.click('text=返信がほしい（お問い合わせ）');
    await mobile.fill('textarea', '対戦中にカードが引けません。手順: デュエルスペースからNPC戦を開始 → 3ターン目で操作不能になります。');
    await mobile.click('text=端末・ブラウザ等の診断情報を添付する（対応がスムーズになります）');
    await mobile.waitForSelector('text=送信される診断情報');
    await mobile.screenshot({ path: path.join(OUT_DIR, 'olg-406-support-form-filled-mobile-375.png') });

    await mobile.click('button:has-text("送信する")');
    await mobile.waitForSelector('text=受付番号');
    await mobile.screenshot({ path: path.join(OUT_DIR, 'olg-406-support-form-receipt-mobile-375.png') });
    await mobile.close();

    const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await withMocks(desktop);
    await desktop.goto(BASE_URL, { waitUntil: 'networkidle' });
    await desktop.click('button:has-text("お問い合わせ・ご意見")');
    await desktop.waitForSelector('h1:has-text("お問い合わせ・ご意見")');
    await desktop.screenshot({ path: path.join(OUT_DIR, 'olg-406-support-form-empty-desktop-1280.png') });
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
