#!/usr/bin/env node
// 契約「スマホ表示最適化の保証」の機械検査本体。
// (.giantship/contracts/smartphone-display-optimization.md)
//
// 1. static-checks: ファイル走査だけの検査(ブラウザ不要、常に実行できる)
// 2. web/dist をビルドして簡易サーバで配信し、playwrightで実際にレンダリングして
//    崩れ/文字サイズ/タップ領域/セーフエリア/PC枠/横持ち案内 を実測する
//
// 1件でも不合格ならexit 1。dynamic側が環境要因(npm install失敗・chromium起動失敗等)で
// 実行できなかった場合も、その項目を「不合格」として明示する(サイレントスキップしない)。
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkOutOfRangeWidthDocumented, checkScreenshotEvidence } from './lib/static-checks.mjs';
import { SCREENS, REPRESENTATIVE_SCREEN_IDS } from './lib/screens.mjs';
import {
  checkNoHorizontalOverflow,
  checkFontAndTapTargets,
  checkSafeArea,
  checkDesktopFrame,
  checkLandscapeGuidance,
  REQUIRED_WIDTHS,
} from './lib/dynamic-checks.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..', '..');

/** @type {{name: string, pass: boolean, findings: string[]}[]} */
const results = [];

function record(name, outcome) {
  results.push({ name, pass: outcome.pass, findings: outcome.findings ?? [] });
}

function printResult(r) {
  console.log(r.pass ? `[PASS] ${r.name}` : `[FAIL] ${r.name}`);
  for (const f of r.findings.slice(0, 8)) console.log(`       - ${f}`);
  if (r.findings.length > 8) console.log(`       ...ほか${r.findings.length - 8}件`);
}

// ---------- 1. static checks ----------
console.log('== 静的検査 (ファイル走査) ==');
record('OUT_OF_RANGE_DOCUMENTED: 375px未満/430px超が対象外である旨の明記', checkOutOfRangeWidthDocumented(REPO_ROOT));
record('SCREENSHOT_EVIDENCE: モバイルエミュレーションのスクショ証跡', checkScreenshotEvidence(REPO_ROOT));
for (const r of results) printResult(r);

// ---------- 2. dynamic checks (playwright) ----------
console.log('\n== 動的検査 (実ブラウザでの実測) ==');

function ensureDeps() {
  if (existsSync(join(REPO_ROOT, 'node_modules', 'playwright'))) return { ok: true };
  console.log('node_modules が無いので `npm install` を実行する…');
  const install = spawnSync('npm', ['install', '--prefer-offline', '--no-audit', '--no-fund'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });
  if (install.status !== 0) return { ok: false, reason: 'npm install に失敗した(ネットワーク不通等)' };
  return { ok: true };
}

function buildWeb() {
  const build = spawnSync('npm', ['run', '--workspace', 'web', 'build'], { cwd: REPO_ROOT, stdio: 'inherit' });
  if (build.status !== 0) return { ok: false, reason: 'npm run --workspace web build に失敗した' };
  return { ok: true };
}

async function serveDist() {
  const dist = join(REPO_ROOT, 'web', 'dist');
  const MIME = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.webp': 'image/webp',
    '.ttf': 'font/ttf',
    '.mp3': 'audio/mpeg',
    '.svg': 'image/svg+xml',
    '.json': 'application/json',
  };
  const server = createServer(async (req, res) => {
    let p = (req.url || '/').split('?')[0];
    if (p === '/') p = '/index.html';
    try {
      const data = await readFile(join(dist, p));
      res.writeHead(200, { 'Content-Type': MIME[extname(p)] || 'application/octet-stream' });
      res.end(data);
    } catch {
      try {
        const data = await readFile(join(dist, 'index.html'));
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(data);
      } catch {
        res.writeHead(404);
        res.end('not found');
      }
    }
  });
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}/` };
}

async function runDynamicChecks() {
  const depsOk = ensureDeps();
  if (!depsOk.ok) {
    record('DYNAMIC_CHECKS: 実行環境の準備', { pass: false, findings: [depsOk.reason] });
    return;
  }
  const buildOk = buildWeb();
  if (!buildOk.ok) {
    record('DYNAMIC_CHECKS: web ビルド', { pass: false, findings: [buildOk.reason] });
    return;
  }

  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch (e) {
    record('DYNAMIC_CHECKS: playwright読み込み', { pass: false, findings: [String(e)] });
    return;
  }

  const { server, baseUrl } = await serveDist();
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch (e) {
    record('DYNAMIC_CHECKS: chromium起動', {
      pass: false,
      findings: [`chromiumを起動できなかった(未インストールの可能性): ${e.message}`],
    });
    server.close();
    return;
  }

  try {
    for (const screen of SCREENS) {
      const page = await browser.newPage({ viewport: { width: 375, height: 844 } });
      page.on('dialog', (d) => d.dismiss().catch(() => {}));
      try {
        await page.goto(baseUrl, { waitUntil: 'load' });
        await page.waitForTimeout(200);
        await screen.enter(page);
        await page.waitForTimeout(200);
      } catch (e) {
        record(`[${screen.label}] 画面到達`, { pass: false, findings: [`画面を開けなかった: ${e.message}`] });
        await page.close();
        continue;
      }

      const overflow = await checkNoHorizontalOverflow(page, REQUIRED_WIDTHS);
      record(`[${screen.label}] レイアウト崩れ0件 (幅${REQUIRED_WIDTHS.join('/')}px)`, overflow);

      const { font, tap } = await checkFontAndTapTargets(page, 375);
      record(`[${screen.label}] 文字サイズ12px以上`, font);
      record(`[${screen.label}] タップ領域44×44px以上`, tap);

      const safeArea = await checkSafeArea(page);
      record(`[${screen.label}] セーフエリア(safe-area-inset-*)対応`, safeArea);

      if (REPRESENTATIVE_SCREEN_IDS.includes(screen.id)) {
        const frame = await checkDesktopFrame(page);
        record(`[${screen.label}] PC/タブレット時のスマホ幅枠・中央表示`, frame);

        const landscape = await checkLandscapeGuidance(page);
        record(`[${screen.label}] 横持ち時の案内表示+状態維持`, landscape);
      }

      await page.close();
    }
  } finally {
    await browser.close();
    server.close();
  }
}

await runDynamicChecks();

for (const r of results.slice(2)) printResult(r);

// ---------- summary ----------
const failed = results.filter((r) => !r.pass);
console.log('\n== 結果 ==');
console.log(`${results.length}件中 ${results.length - failed.length}件合格 / ${failed.length}件不合格`);
if (failed.length > 0) {
  console.log('\n不合格項目:');
  for (const r of failed) console.log(`- ${r.name}`);
  process.exit(1);
}
process.exit(0);
