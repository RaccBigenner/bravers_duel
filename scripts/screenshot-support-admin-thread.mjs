// OLG-406 残り: 返信スレッド(support_message)の見た目確認用スクリーンショット。
// screenshot-support-form.mjsと同じ軽量チェック(実サーバー無し、fetchだけplaywrightでmock)。
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const BASE_URL = process.argv[2] ?? 'http://localhost:4321/';
const OUT_DIR = path.resolve('screenshots');
mkdirSync(OUT_DIR, { recursive: true });

const TICKET = {
  ticketId: '55555555-6666-4777-8888-999999999999',
  receiptId: 'SUP-20260812-000042',
  category: 'bug',
  kind: 'response_required',
  status: 'open',
  body: '対戦中にカードが引けません。手順: デュエルスペースからNPC戦を開始→3ターン目で操作不能になります。',
  submittedAtEpochMs: Date.parse('2026-08-12T09:00:00Z'),
};

const ADMIN_TOKEN = 'screenshot-only-token';

async function withMocks(page) {
  let replied = false;
  await page.route('**/support/admin/tickets/list', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ type: 'supportTicketAdminList', tickets: [TICKET] }),
    }),
  );
  await page.route('**/support/admin/tickets/messages', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        type: 'supportMessageList',
        messages: replied
          ? [
              {
                messageId: '1',
                sender: 'player',
                body: '対戦中にカードが引けません。手順は上記の通りです。',
                createdAtEpochMs: Date.parse('2026-08-12T09:00:00Z'),
              },
              {
                messageId: '2',
                sender: 'admin',
                body: 'ご報告ありがとうございます。現在調査中です。しばらくお待ちください。',
                createdAtEpochMs: Date.parse('2026-08-12T09:10:00Z'),
              },
            ]
          : [
              {
                messageId: '1',
                sender: 'player',
                body: '対戦中にカードが引けません。手順は上記の通りです。',
                createdAtEpochMs: Date.parse('2026-08-12T09:00:00Z'),
              },
            ],
      }),
    }),
  );
  await page.route('**/support/admin/tickets/reply', (route) => {
    replied = true;
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        messageId: '2',
        sender: 'admin',
        body: 'ご報告ありがとうございます。現在調査中です。しばらくお待ちください。',
        createdAtEpochMs: Date.parse('2026-08-12T09:10:00Z'),
      }),
    });
  });
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    const mobile = await browser.newPage({ viewport: { width: 375, height: 812 } });
    await withMocks(mobile);
    await mobile.goto(`${BASE_URL}?admin=support-tickets`, { waitUntil: 'networkidle' });
    await mobile.fill('input[type="password"]', ADMIN_TOKEN);
    await mobile.click('button:has-text("接続する")');
    await mobile.waitForSelector(`text=${TICKET.receiptId}`);
    await mobile.click(`text=${TICKET.receiptId}`);
    await mobile.waitForSelector('text=返信スレッド');
    await mobile.waitForSelector('text=対戦中にカードが引けません。手順は上記の通りです。');
    await mobile.screenshot({ path: path.join(OUT_DIR, 'olg-406-support-admin-thread-open-375.png') });

    await mobile.fill('textarea[placeholder="返信内容を入力してください"]', 'ご報告ありがとうございます。現在調査中です。しばらくお待ちください。');
    await mobile.click('button:has-text("返信する")');
    await mobile.waitForSelector('text=ご報告ありがとうございます。現在調査中です。しばらくお待ちください。');
    await mobile.screenshot({ path: path.join(OUT_DIR, 'olg-406-support-admin-thread-replied-375.png') });
    await mobile.close();

    console.log('OK: screenshots written to', OUT_DIR);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
