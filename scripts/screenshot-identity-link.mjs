// OLG-112: LINE/Google連携ボタン・連携結果表示の見た目確認用スクリーンショット。
// 実サーバーを起動せず、/me/active-match と /auth/link/{provider}/start だけをplaywrightでmockし、
// ビルド済みdistをそのまま表示する（screenshot-support-form.mjsと同じ軽量チェック）。
// `.home`は自前でoverflow-y:autoする固定高さcontainerなので、documentは伸びずfullPage
// screenshotが効かない。対象要素をscrollIntoViewIfNeededしてから通常screenshotを撮る。
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const BASE_URL = process.argv[2] ?? 'http://localhost:4321/';
const OUT_DIR = path.resolve('screenshots');
mkdirSync(OUT_DIR, { recursive: true });

async function withActiveMatchMock(page) {
  await page.route('**/me/active-match', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ type: 'activeMatch', match: null }) }),
  );
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    const mobile = await browser.newPage({ viewport: { width: 375, height: 812 }, locale: 'ja-JP' });
    await withActiveMatchMock(mobile);
    await mobile.goto(BASE_URL, { waitUntil: 'networkidle' });
    await mobile.waitForSelector('text=LINEで連携する');
    await mobile.locator('.identity-link-panel').scrollIntoViewIfNeeded();
    await mobile.screenshot({ path: path.join(OUT_DIR, 'olg-112-identity-link-home-mobile-375.png') });

    // 実OAuth client未設定の現状（社長のOAuth登録待ち）: controllerはPROVIDER_LINK_UNAVAILABLEを返す。
    await mobile.route('**/auth/link/line/start', (route) =>
      route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'PROVIDER_LINK_UNAVAILABLE' }) }),
    );
    await mobile.click('button:has-text("LINEで連携する")');
    await mobile.waitForSelector('text=現在この連携方法は利用できません');
    await mobile.screenshot({ path: path.join(OUT_DIR, 'olg-112-identity-link-unavailable-mobile-375.png') });
    await mobile.close();

    // callback成功で戻ってきた直後の表示（?identityLink=success&provider=line）。
    const success = await browser.newPage({ viewport: { width: 375, height: 812 }, locale: 'ja-JP' });
    await withActiveMatchMock(success);
    await success.goto(`${BASE_URL}?identityLink=success&provider=line`, { waitUntil: 'networkidle' });
    await success.waitForSelector('text=連携が完了しました');
    await success.locator('.identity-link-panel').scrollIntoViewIfNeeded();
    await success.screenshot({ path: path.join(OUT_DIR, 'olg-112-identity-link-success-mobile-375.png') });
    await success.close();

    const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'ja-JP' });
    await withActiveMatchMock(desktop);
    await desktop.goto(BASE_URL, { waitUntil: 'networkidle' });
    await desktop.waitForSelector('text=Googleで連携する');
    await desktop.locator('.identity-link-panel').scrollIntoViewIfNeeded();
    await desktop.screenshot({ path: path.join(OUT_DIR, 'olg-112-identity-link-home-desktop-1280.png') });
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
