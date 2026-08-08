#!/usr/bin/env node
// cards.racc.games をブラウザ(playwright headless chromium)で開き、正常に表示される
// (ブランク/エラーにならない)ことをスクリーンショット付きで確認するワンオフスクリプト。
import { chromium } from "playwright";
import path from "node:path";

const TARGET_URL = "https://cards.racc.games/";
const SHOT_PATH = path.resolve("screenshots/check-cards-racc-games.png");

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const response = await page.goto(TARGET_URL, { waitUntil: "networkidle", timeout: 30_000 });
    if (!response) throw new Error("no response received from navigation");

    const title = await page.title();
    const bodyText = (await page.locator("body").innerText()).trim();

    await page.screenshot({ path: SHOT_PATH, fullPage: true });

    console.log(`STATUS=${response.status()}`);
    console.log(`TITLE=${title}`);
    console.log(`BODY_TEXT_LEN=${bodyText.length}`);
    console.log(`BODY_TEXT_HEAD=${bodyText.slice(0, 300).replace(/\n/g, " / ")}`);
    console.log(`SHOT_PATH=${SHOT_PATH}`);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("NG:", err);
  process.exitCode = 1;
});
