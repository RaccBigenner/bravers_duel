#!/usr/bin/env node
// ブラウザ自動操作(playwright)が起動できることを確認するだけの最小スモークテスト。
// 対象アプリの見た目確認等はこの上に別スクリプトとして積む想定。
import { chromium } from "playwright";
import { mkdtempSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent("<html><body><h1 id='ok'>playwright-launch-ok</h1></body></html>");
    const text = await page.textContent("#ok");
    if (text !== "playwright-launch-ok") {
      throw new Error(`unexpected content: ${text}`);
    }

    const outDir = mkdtempSync(path.join(tmpdir(), "playwright-smoke-"));
    const shotPath = path.join(outDir, "smoke.png");
    await page.screenshot({ path: shotPath });
    if (!existsSync(shotPath) || statSync(shotPath).size === 0) {
      throw new Error(`screenshot not written: ${shotPath}`);
    }

    const version = browser.version();
    console.log(`OK: chromium launched (browser version ${version}), page rendered and read back correctly.`);
    console.log(`OK: screenshot capture works (${shotPath}, ${statSync(shotPath).size} bytes).`);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("NG:", err);
  process.exitCode = 1;
});
