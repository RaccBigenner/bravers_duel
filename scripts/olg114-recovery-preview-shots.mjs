#!/usr/bin/env node
// OLG-114 (複数タブ操作権/観戦制御) 差し戻し対応の再チェック用スクリーンショット。
// OLG-133のbattleDisplayAdapter統合後、__recovery_preview=spectator でプロトタイプと
// 同じ盤面部品を使った観戦バッジ表示を確認するための一回限りのスクリプト。
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';

const BASE = process.env.PREVIEW_BASE_URL ?? 'http://127.0.0.1:5183';
const OUT_DIR = new URL('../screenshots/', import.meta.url).pathname;

const shots = [
  { mode: 'playing', viewport: { width: 1440, height: 900 }, name: 'olg114b-operator-pc.png' },
  { mode: 'playing', viewport: { width: 390, height: 844 }, name: 'olg114b-operator-mobile.png' },
  { mode: 'spectator', viewport: { width: 1440, height: 900 }, name: 'olg114b-spectator-pc.png' },
  { mode: 'spectator', viewport: { width: 390, height: 844 }, name: 'olg114b-spectator-mobile.png' },
];

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  const browser = await chromium.launch();
  try {
    for (const shot of shots) {
      const page = await browser.newPage({ viewport: shot.viewport });
      const url = `${BASE}/?__recovery_preview=${shot.mode}`;
      await page.goto(url, { waitUntil: 'networkidle' });
      await page.waitForTimeout(150);
      const dest = `${OUT_DIR}${shot.name}`;
      await page.screenshot({ path: dest, fullPage: true });
      console.log(`OK: ${shot.name} <- ${url}`);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
