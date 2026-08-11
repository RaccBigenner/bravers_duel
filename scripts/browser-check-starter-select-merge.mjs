#!/usr/bin/env node
// OLG-200/202統合(ship/jmskb0zn7296+ship/jmsnb3c6d664のマージ)後、
// 現行ブランチのdevサーバーでstarter選択画面(デッキ箱UI)が壊れず表示されることを確認するワンオフスクリプト。
import { chromium } from "playwright";
import path from "node:path";

const TARGET_URL = process.env.TARGET_URL ?? "http://localhost:5183/?__starter_preview=list";
const SHOT_PATH = path.resolve("screenshots/olg-200-202-merge-verify-starter-box.png");

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const consoleErrors = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(String(err)));

    await page.goto(TARGET_URL, { waitUntil: "networkidle", timeout: 30_000 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: SHOT_PATH, fullPage: true });

    console.log(`CONSOLE_ERRORS=${consoleErrors.length}`);
    if (consoleErrors.length > 0) {
      console.log(JSON.stringify(consoleErrors, null, 2));
    }
    console.log(`SCREENSHOT=${SHOT_PATH}`);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
