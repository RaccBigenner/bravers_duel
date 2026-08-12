// OLG-406 残り: player側の返信スレッド閲覧・追記の見た目確認用スクリーンショット。
// 実サーバーを起動せず、`/me/active-match`・`/support/ticket`・`/support/ticket/thread`・
// `/support/ticket/reply`をplaywrightでmockし、ビルド済みdistをそのまま表示する
// (screenshot-support-form.mjsと同じ軽量チェック)。
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const BASE_URL = process.argv[2] ?? 'http://localhost:4321/';
const OUT_DIR = path.resolve('screenshots');
mkdirSync(OUT_DIR, { recursive: true });

const SUCCESS_RESPONSE = {
  type: 'supportTicket',
  receiptId: 'SUP-20260812-000042',
  kind: 'response_required',
};

async function withMocks(page) {
  let replied = false;
  await page.route('**/me/active-match', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ type: 'activeMatch', match: null }) }),
  );
  await page.route('**/support/ticket', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(SUCCESS_RESPONSE) }),
  );
  await page.route('**/support/ticket/thread', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        type: 'supportMessageList',
        messages: replied
          ? [
              {
                messageId: '1',
                sender: 'admin',
                body: 'ご報告ありがとうございます。現在調査中です。しばらくお待ちください。',
                createdAtEpochMs: Date.parse('2026-08-12T09:10:00Z'),
              },
            ]
          : [],
      }),
    }),
  );
  await page.route('**/support/ticket/reply', (route) => {
    replied = true;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        messageId: '2',
        sender: 'player',
        body: '続報です。再現手順を追加しました。',
        createdAtEpochMs: Date.parse('2026-08-12T09:20:00Z'),
      }),
    });
  });
}

async function reachReceipt(page) {
  await page.goto(BASE_URL, { waitUntil: 'networkidle' });
  await page.click('button:has-text("お問い合わせ・ご意見")');
  await page.waitForSelector('h1:has-text("お問い合わせ・ご意見")');
  await page.selectOption('select', 'bug');
  await page.click('text=返信がほしい（お問い合わせ）');
  await page.fill('textarea', '対戦中にカードが引けません。手順: デュエルスペースからNPC戦を開始 → 3ターン目で操作不能になります。');
  await page.click('button:has-text("送信する")');
  await page.waitForSelector('text=受付番号');
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    const mobile = await browser.newPage({ viewport: { width: 375, height: 812 } });
    await withMocks(mobile);
    await reachReceipt(mobile);
    await mobile.screenshot({ path: path.join(OUT_DIR, 'olg-406-support-thread-receipt-mobile-375.png') });

    await mobile.click('button:has-text("やり取りを見る")');
    await mobile.waitForSelector('text=まだ返信はありません。');
    await mobile.screenshot({ path: path.join(OUT_DIR, 'olg-406-support-thread-empty-mobile-375.png') });

    await mobile.fill('textarea', '続報です。再現手順を追加しました。');
    await mobile.click('button:has-text("追記を送る")');
    // textareaの入力値と紛れないよう、投稿後に増える一覧側の要素(li.support-form-thread-message-player)を待つ。
    await mobile.waitForSelector('.support-form-thread-message-player');
    await mobile.screenshot({ path: path.join(OUT_DIR, 'olg-406-support-thread-replied-mobile-375.png') });
    await mobile.close();

    const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await withMocks(desktop);
    await reachReceipt(desktop);
    await desktop.click('button:has-text("やり取りを見る")');
    await desktop.waitForSelector('text=まだ返信はありません。');
    await desktop.screenshot({ path: path.join(OUT_DIR, 'olg-406-support-thread-empty-desktop-1280.png') });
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
