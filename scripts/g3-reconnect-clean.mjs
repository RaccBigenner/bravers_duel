#!/usr/bin/env node
// g3-reconnect-check.mjsの反省: 連続実行で seat token rate limit に触れた疑いがあるため、
// 単発クリーンな1本勝負でreload後resumeまで確認する。
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const BASE = 'http://localhost:5173';
const CLIENT_HEADER = { 'X-Bravers-Duel-Client': 'web-v1', 'Content-Type': 'application/json' };
const SHOT_DIR = '/tmp/bravers-verify-shots';
mkdirSync(SHOT_DIR, { recursive: true });

async function establishGuestSession(page) {
  await page.goto(BASE);
  await page.evaluate(async (headers) => {
    await fetch('/auth/bootstrap', { method: 'POST', headers, credentials: 'same-origin', body: '{}' });
    await fetch('/auth/guest', { method: 'POST', headers, credentials: 'same-origin', body: '{}' });
  }, CLIENT_HEADER);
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

  try {
    await establishGuestSession(host);
    await establishGuestSession(guest);

    await host.reload();
    await clickByText(host, '友達と対戦');
    await clickByText(host, 'ルームを作る');
    await host.waitForSelector('.room-lobby-code', { timeout: 10_000 });
    const code = (await host.textContent('.room-lobby-code'))?.trim();
    console.log('room code:', code);

    await guest.reload();
    await clickByText(guest, '友達と対戦');
    await guest.fill('#room-join-code', code);
    await clickByText(guest, 'コードで参加する');
    await guest.waitForSelector('text=準備完了にする', { timeout: 10_000 });

    await clickByText(host, '準備完了にする');
    await clickByText(guest, '準備完了にする');
    await guest.waitForTimeout(3_000);
    await guest.screenshot({ path: `${SHOT_DIR}/8-guest-battle-clean.png` });

    console.log('== 60秒待ってからguestをreload(seat tokenの outstanding/rate limitを避ける) ==');
    await guest.waitForTimeout(31_000); // SEAT_TOKEN_TTL_MS=30000経過を待つ

    await guest.reload();
    await guest.waitForTimeout(3_000);
    await guest.screenshot({ path: `${SHOT_DIR}/9-guest-reload-clean.png` });
    console.log('[after reload]', (await guest.textContent('body'))?.slice(0, 200));

    const resumeButton = guest.locator('button').filter({ hasText: /Open match|再開|試合を開く/ }).first();
    if (await resumeButton.isVisible().catch(() => false)) {
      console.log('clicking resume button');
      await resumeButton.click();
      await guest.waitForTimeout(3_000);
    }
    await guest.screenshot({ path: `${SHOT_DIR}/10-guest-resumed-clean.png` });
    console.log('[final]', (await guest.textContent('body'))?.slice(0, 200));
    console.log('DONE');
  } catch (error) {
    console.error('NG:', error);
    await guest.screenshot({ path: `${SHOT_DIR}/error-clean.png` }).catch(() => {});
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main();
