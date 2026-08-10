#!/usr/bin/env node
// 本体ゲーム(ローカルdevサーバー)のGallery画面で、公開済み(vol1)カード144枚が
// すべて正常表示される(枚数一致・レンダリングエラーなし)ことを確認するワンオフスクリプト。
import { chromium } from "playwright";
import path from "node:path";

const TARGET_URL = process.env.TARGET_URL ?? "http://localhost:5173/";
const SHOT_PATH = path.resolve("screenshots/gallery-vol1-144cards.png");
const EXPECTED_COUNT = 144;

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    const consoleErrors = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(String(err)));

    await page.goto(TARGET_URL, { waitUntil: "networkidle", timeout: 30_000 });

    // Home画面から「カード一覧(Gallery)」へ遷移
    const galleryLink = page.getByRole("button", { name: /カード一覧|ギャラリー|Gallery/i }).first();
    await galleryLink.click({ timeout: 10_000 });

    await page.waitForTimeout(500);

    // カード枚数の表示(例: "144枚")または実際のカード要素数で数える
    const cardLocator = page.locator("[data-card-code], .card-frame, [class*=cardFrame]");
    const cardCount = await cardLocator.count();

    await page.screenshot({ path: SHOT_PATH, fullPage: true });

    // .page は内部スクロール(overflow-y:auto)なので、末尾までスクロールして
    // 最後のカード(144枚目)も壊れずレンダリングされているか確認する。
    await page.evaluate(() => {
      const el = document.querySelector(".page");
      if (el) el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(300);
    const BOTTOM_SHOT_PATH = SHOT_PATH.replace(".png", "-bottom.png");
    await page.screenshot({ path: BOTTOM_SHOT_PATH });

    const lastCardText = await cardLocator.last().innerText();
    const brokenImages = await page.evaluate(() =>
      Array.from(document.images).filter((img) => !img.complete || img.naturalWidth === 0).length
    );

    console.log(`CARD_ELEMENT_COUNT=${cardCount}`);
    console.log(`EXPECTED=${EXPECTED_COUNT}`);
    console.log(`BROKEN_IMAGES=${brokenImages}`);
    console.log(`LAST_CARD_TEXT=${lastCardText.replace(/\n/g, " / ")}`);
    console.log(`CONSOLE_ERRORS=${consoleErrors.length}`);
    if (consoleErrors.length > 0) {
      console.log("CONSOLE_ERROR_SAMPLE=" + consoleErrors.slice(0, 5).join(" | "));
    }
    console.log(`SHOT_PATH=${SHOT_PATH}`);
    console.log(`BOTTOM_SHOT_PATH=${BOTTOM_SHOT_PATH}`);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("NG:", err);
  process.exitCode = 1;
});
