#!/usr/bin/env node
// 直前のg3-room-e2e-check.mjsの続き相当: guestのreload後、Resumeボタンを押して
// 実際に対戦画面へ戻れるかまで確認する。同一プロセス内で完結させる。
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
  guest.on('pageerror', (err) => console.log('[guest pageerror]', err.message));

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
    await guest.waitForSelector('text=Actions, text=アクション', { timeout: 20_000 }).catch(() => {});
    await guest.waitForTimeout(2_000);

    console.log('== guest: 1手指してからreload ==');
    // 合法手のうち先頭を押す(Actionsパネルのボタン)
    const actionButtons = guest.locator('button').filter({ hasText: /Play character|Use skill|End play phase/ });
    const count = await actionButtons.count();
    console.log('legal action buttons:', count);
    if (count > 0) {
      await actionButtons.first().click();
      await guest.waitForTimeout(1_500);
    }
    await guest.screenshot({ path: `${SHOT_DIR}/5-guest-after-action.png` });

    console.log('== guest reload → Resumeクリック ==');
    await guest.reload();
    await guest.waitForTimeout(2_000);
    await guest.screenshot({ path: `${SHOT_DIR}/6-guest-reload-banner.png` });

    const resumeButton = guest.locator('button').filter({ hasText: /Open match|再開|試合を開く/ }).first();
    const hasResume = await resumeButton.isVisible().catch(() => false);
    console.log('resume button visible:', hasResume);
    if (hasResume) {
      await resumeButton.click();
      await guest.waitForTimeout(3_000);
    }
    await guest.screenshot({ path: `${SHOT_DIR}/7-guest-after-resume.png` });
    console.log('[guest after resume] body text抜粋:', (await guest.textContent('body'))?.slice(0, 200));

    console.log('DONE');
  } catch (error) {
    console.error('NG:', error);
    await guest.screenshot({ path: `${SHOT_DIR}/error-guest2.png` }).catch(() => {});
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main();
