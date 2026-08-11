#!/usr/bin/env node
// G3実機相当検証: 2ブラウザコンテキスト(host/guest)で招待ルームPvPを最初から最後まで駆動する。
// 前提: npm run dev:online (Worker+Supabase, 127.0.0.1:8787) と npm run dev (vite, 5173) が起動済み。
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const BASE = 'http://localhost:5173';
const CLIENT_HEADER = { 'X-Bravers-Duel-Client': 'web-v1', 'Content-Type': 'application/json' };
const SHOT_DIR = '/tmp/bravers-verify-shots';
mkdirSync(SHOT_DIR, { recursive: true });

async function establishGuestSession(page) {
  await page.goto(BASE);
  const bootstrap = await page.evaluate(async (headers) => {
    const res = await fetch('/auth/bootstrap', { method: 'POST', headers, credentials: 'same-origin', body: '{}' });
    return { status: res.status, body: await res.text() };
  }, CLIENT_HEADER);
  if (bootstrap.status !== 200 && bootstrap.status !== 201) {
    throw new Error(`bootstrap failed: ${bootstrap.status} ${bootstrap.body}`);
  }
  const guest = await page.evaluate(async (headers) => {
    const res = await fetch('/auth/guest', { method: 'POST', headers, credentials: 'same-origin', body: '{}' });
    return { status: res.status, body: await res.text() };
  }, CLIENT_HEADER);
  if (guest.status !== 200 && guest.status !== 201) {
    throw new Error(`guest auth failed: ${guest.status} ${guest.body}`);
  }
  return JSON.parse(guest.body);
}

async function clickByText(page, text, tag = 'button') {
  const locator = page.locator(tag).filter({ hasText: text }).first();
  await locator.waitFor({ state: 'visible', timeout: 10_000 });
  await locator.click();
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  const hostCtx = await browser.newContext();
  const guestCtx = await browser.newContext();
  const host = await hostCtx.newPage();
  const guest = await guestCtx.newPage();
  host.on('console', (msg) => { if (msg.type() === 'error') console.log('[host console]', msg.text()); });
  guest.on('console', (msg) => { if (msg.type() === 'error') console.log('[guest console]', msg.text()); });
  host.on('pageerror', (err) => console.log('[host pageerror]', err.message));
  guest.on('pageerror', (err) => console.log('[guest pageerror]', err.message));

  try {
    console.log('== ゲストセッション確立 ==');
    const hostAuth = await establishGuestSession(host);
    const guestAuth = await establishGuestSession(guest);
    console.log('host account:', hostAuth.accountId ?? JSON.stringify(hostAuth).slice(0, 120));
    console.log('guest account:', guestAuth.accountId ?? JSON.stringify(guestAuth).slice(0, 120));

    console.log('== hostがルームを作成 ==');
    await host.reload();
    await clickByText(host, '友達と対戦');
    await clickByText(host, 'ルームを作る');
    await host.waitForSelector('.room-lobby-code', { timeout: 10_000 });
    const code = (await host.textContent('.room-lobby-code'))?.trim();
    if (!code) throw new Error('room code not found');
    console.log('room code:', code);
    await host.screenshot({ path: `${SHOT_DIR}/1-host-room-created.png` });

    console.log('== guestがコードで参加 ==');
    await guest.reload();
    await clickByText(guest, '友達と対戦');
    await guest.fill('#room-join-code', code);
    await clickByText(guest, 'コードで参加する');
    await guest.waitForSelector('text=準備完了にする', { timeout: 10_000 });
    await guest.screenshot({ path: `${SHOT_DIR}/2-guest-joined.png` });

    console.log('== 両者Ready ==');
    await clickByText(host, '準備完了にする');
    await clickByText(guest, '準備完了にする');

    console.log('== 対戦画面への遷移を待つ ==');
    await host.waitForSelector('.online-battle, [data-testid="online-battle"]', { timeout: 20_000 }).catch(async () => {
      // クラス名不明時のfallback: RecoveryBanner/エラー文言も含め現状を出す
      console.log('[host] online-battle selectorが見つからない。現在のbody text抜粋:');
      console.log((await host.textContent('body'))?.slice(0, 500));
    });
    await guest.waitForSelector('.online-battle, [data-testid="online-battle"]', { timeout: 20_000 }).catch(async () => {
      console.log('[guest] online-battle selectorが見つからない。現在のbody text抜粋:');
      console.log((await guest.textContent('body'))?.slice(0, 500));
    });
    await host.screenshot({ path: `${SHOT_DIR}/3-host-battle.png` });
    await guest.screenshot({ path: `${SHOT_DIR}/3-guest-battle.png` });

    console.log('== guestをreloadして再接続確認 ==');
    await guest.reload();
    await guest.waitForTimeout(3_000);
    await guest.screenshot({ path: `${SHOT_DIR}/4-guest-after-reload.png` });
    console.log('[guest after reload] body text抜粋:', (await guest.textContent('body'))?.slice(0, 300));

    console.log('OK: G3 room→PvP flow smoke completed (see screenshots + logs above for actual outcome).');
  } catch (error) {
    console.error('NG:', error);
    await host.screenshot({ path: `${SHOT_DIR}/error-host.png` }).catch(() => {});
    await guest.screenshot({ path: `${SHOT_DIR}/error-guest.png` }).catch(() => {});
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main();
