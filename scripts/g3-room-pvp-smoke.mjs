#!/usr/bin/env node
// G3(招待ルームPvP)の実ブラウザ2セッション・スモークテスト。
// host/guestの2 browser contextで「ルーム作成→コード参加→両者Ready→対戦画面→
// guest reload→再接続」まで通しで駆動し、各段階を実際の画面から検証する。
//
// 前提(このスクリプト自身は起動しない、別途あらかじめ立てておくこと):
//   npm run dev:online   (Worker+Supabase local stack, 127.0.0.1:8787)
//   npm run dev          (vite, 127.0.0.1:5173)
//
// 使い方:
//   node scripts/g3-room-pvp-smoke.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';

const BASE = process.env.G3_SMOKE_BASE ?? 'http://localhost:5173';
const CLIENT_HEADER = { 'X-Bravers-Duel-Client': 'web-v1', 'Content-Type': 'application/json' };
const SHOT_DIR = path.join(tmpdir(), 'g3-room-pvp-smoke');
mkdirSync(SHOT_DIR, { recursive: true });

async function establishGuestSession(page) {
  await page.goto(BASE);
  await page.evaluate(async (headers) => {
    const bootstrap = await fetch('/auth/bootstrap', { method: 'POST', headers, credentials: 'same-origin', body: '{}' });
    if (!bootstrap.ok) throw new Error(`bootstrap failed: ${bootstrap.status}`);
    const guest = await fetch('/auth/guest', { method: 'POST', headers, credentials: 'same-origin', body: '{}' });
    if (!guest.ok) throw new Error(`guest auth failed: ${guest.status}`);
  }, CLIENT_HEADER);
}

async function clickByText(page, text, tag = 'button') {
  const locator = page.locator(tag).filter({ hasText: text }).first();
  await locator.waitFor({ state: 'visible', timeout: 10_000 });
  await locator.click();
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  const host = await (await browser.newContext()).newPage();
  const guest = await (await browser.newContext()).newPage();

  try {
    await establishGuestSession(host);
    await establishGuestSession(guest);

    console.log('== hostがルームを作成 ==');
    await host.reload();
    await clickByText(host, '友達と対戦');
    await clickByText(host, 'ルームを作る');
    await host.waitForSelector('.room-lobby-code', { timeout: 10_000 });
    const code = (await host.textContent('.room-lobby-code'))?.trim();
    if (!code) throw new Error('room code not shown');
    console.log('room code:', code);

    console.log('== guestがコードで参加 ==');
    await guest.reload();
    await clickByText(guest, '友達と対戦');
    await guest.fill('#room-join-code', code);
    await clickByText(guest, 'コードで参加する');
    await guest.waitForSelector('text=準備完了にする', { timeout: 10_000 });

    console.log('== 両者Ready → 対戦画面 ==');
    await clickByText(host, '準備完了にする');
    await clickByText(guest, '準備完了にする');
    await guest.waitForTimeout(3_000);
    await host.screenshot({ path: path.join(SHOT_DIR, '1-host-battle.png') });
    await guest.screenshot({ path: path.join(SHOT_DIR, '2-guest-battle.png') });

    const hostSeesActions = await host.getByText(/Actions|アクション/).first().isVisible().catch(() => false);
    const guestSeesActions = await guest.getByText(/Actions|アクション/).first().isVisible().catch(() => false);
    if (!hostSeesActions && !guestSeesActions) {
      throw new Error('どちらの画面にも対戦アクションパネルが出ていない(対戦開始に失敗した疑い)');
    }

    console.log('== SEAT_TOKEN_TTL経過を待ってからguestをreload(再接続確認) ==');
    await guest.waitForTimeout(31_000);
    await guest.reload();
    await guest.waitForTimeout(3_000);
    await guest.screenshot({ path: path.join(SHOT_DIR, '3-guest-after-reload.png') });

    const busyBanner = await guest.getByText(/The service is busy|接続が混み合っています/).first().isVisible().catch(() => false);
    if (busyBanner) {
      throw new Error('reload後にエラーバナー("service is busy")が出た(再接続に失敗)');
    }

    const resumeButton = guest.locator('button').filter({ hasText: /Open match|再開|試合を開く/ }).first();
    if (await resumeButton.isVisible().catch(() => false)) {
      await resumeButton.click();
      await guest.waitForTimeout(3_000);
    }
    await guest.screenshot({ path: path.join(SHOT_DIR, '4-guest-after-resume.png') });
    const guestBackInBattle = await guest.getByText(/Actions|アクション|Opponent|相手/).first().isVisible().catch(() => false);
    if (!guestBackInBattle) {
      throw new Error('reload後、対戦画面/アクションへ戻れなかった');
    }

    console.log(`OK: room→PvP対戦→reload再接続まで一通り確認できた。screenshots: ${SHOT_DIR}`);
  } catch (error) {
    console.error('NG:', error);
    await host.screenshot({ path: path.join(SHOT_DIR, 'error-host.png') }).catch(() => {});
    await guest.screenshot({ path: path.join(SHOT_DIR, 'error-guest.png') }).catch(() => {});
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main();
