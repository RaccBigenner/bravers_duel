#!/usr/bin/env node
// playwrightで起動したブラウザがgithub.comへ遷移した時、画面右上のアイコン表示から
// 「ログイン中」か「サインイン待ち」かを判定するスクリプト。
// 注意: このスクリプトはRaccTermの「作業用Chrome」(CDP:9222、人間ログイン済みセッション)とは
// 無関係の、毎回まっさらなセッションで起動するheadlessブラウザである。
// そのためcookie/storageStateを持ち込まない限り、判定結果は常に「未ログイン」になる。
// (詳細: memory playwright-browser-automation-ready / g0-card-publish-pipeline-blocked)
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TARGET_URL = "https://github.com/";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, "..", "screenshots");

async function main() {
  mkdirSync(outDir, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    const response = await page.goto(TARGET_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
    if (!response || !response.ok()) {
      throw new Error(`navigation failed: status=${response?.status()}`);
    }

    // 右上のアイコン領域を判定する:
    // - 未ログイン: "Sign in" リンクが見える
    // - ログイン中: アバター画像(alt="@<username>")が見える、"Sign in"は無い
    const signInLink = page.getByRole("link", { name: "Sign in" }).first();
    const avatarIcon = page.locator('img.avatar, img[alt^="@"]').first();

    const hasSignIn = await signInLink.isVisible().catch(() => false);
    const hasAvatar = await avatarIcon.isVisible().catch(() => false);

    let verdict;
    let accountLabel = null;
    if (hasAvatar && !hasSignIn) {
      verdict = "logged_in";
      accountLabel = await avatarIcon.getAttribute("alt").catch(() => null);
    } else if (hasSignIn) {
      verdict = "signed_out";
    } else {
      verdict = "unknown";
    }

    const shotPath = path.join(outDir, "playwright-github-login-state.png");
    await page.screenshot({ path: shotPath });

    console.log(`VERDICT=${verdict}`);
    console.log(`ACCOUNT_LABEL=${accountLabel ?? "(none)"}`);
    console.log(`SHOT_PATH=${shotPath}`);
    console.log(
      "NOTE: this is a fresh headless session with no imported cookies/storageState, " +
        "so 'signed_out' here does NOT reflect the human-authenticated 作業用Chrome (CDP:9222) session state."
    );
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("NG:", err);
  process.exitCode = 1;
});
