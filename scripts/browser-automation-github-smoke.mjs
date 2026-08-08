#!/usr/bin/env node
// ブラウザ自動操作(playwright)で実際のネットワーク先(github.com)へ遷移し、
// 画面が表示されることを確認するスモークテスト。
// browser-automation-smoke.mjs はローカルHTML(setContent)のみで通信を伴わないため、
// 実際のGitHub操作代行の前段確認として別スクリプトで用意する。
import { chromium } from "playwright";
import { mkdtempSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const TARGET_URL = "https://github.com/";

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const response = await page.goto(TARGET_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });

    if (!response) {
      throw new Error("no response received from navigation");
    }
    if (!response.ok()) {
      throw new Error(`unexpected HTTP status: ${response.status()}`);
    }

    const title = await page.title();
    if (!/github/i.test(title)) {
      throw new Error(`unexpected page title: ${title}`);
    }

    const outDir = mkdtempSync(path.join(tmpdir(), "playwright-github-smoke-"));
    const shotPath = path.join(outDir, "github-com.png");
    await page.screenshot({ path: shotPath });
    if (!existsSync(shotPath) || statSync(shotPath).size === 0) {
      throw new Error(`screenshot not written: ${shotPath}`);
    }

    console.log(`OK: navigated to ${TARGET_URL} (status ${response.status()}).`);
    console.log(`OK: page title looks correct ("${title}").`);
    console.log(`OK: screenshot capture works (${shotPath}, ${statSync(shotPath).size} bytes).`);
    console.log(`SHOT_PATH=${shotPath}`);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("NG:", err);
  process.exitCode = 1;
});
