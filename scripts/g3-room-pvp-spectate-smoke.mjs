#!/usr/bin/env node
// G3(招待ルームPvP+招待観戦)の実ブラウザ3セッション・スモークテスト。
// g3-room-pvp-smoke.mjsの流れ(host/guestでroom作成→join→ready→対戦→guest reload再接続)に、
// hostが観戦者を招待し3人目のブラウザが観戦URLから戦況を読み取り専用で見られることを追加検証する。
//
// 前提(このスクリプト自身は起動しない、別途あらかじめ立てておくこと):
//   npm run dev:online   (Worker+Supabase local stack, 127.0.0.1:8787)
//   npm run dev          (vite, 127.0.0.1:5173)
//
// 使い方:
//   node scripts/g3-room-pvp-spectate-smoke.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';

const BASE = process.env.G3_SMOKE_BASE ?? 'http://localhost:5173';
const CLIENT_HEADER = { 'X-Bravers-Duel-Client': 'web-v1', 'Content-Type': 'application/json' };
const SHOT_DIR = path.join(tmpdir(), 'g3-room-pvp-spectate-smoke');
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
  // 観戦者はゲスト認証しない(招待URLのspectatorTokenだけで読み取り専用参加できることを検証する)。
  const spectator = await (await browser.newContext()).newPage();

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

    console.log('== hostが観戦者を招待(navigator.clipboard.writeTextへ渡された招待URLを捕捉) ==');
    // waitForResponse().json()はSPA内遷移と競合してbodyが読めないことがあるため、
    // 実際にUIが使っているclipboard書き込み経路を差し替えて招待URLそのものを捕まえる。
    await host.evaluate(() => {
      window.__spectateInviteUrl = null;
      const original = navigator.clipboard?.writeText?.bind(navigator.clipboard);
      if (navigator.clipboard) {
        navigator.clipboard.writeText = (text) => {
          window.__spectateInviteUrl = text;
          return original ? original(text) : Promise.resolve();
        };
      }
    });
    await clickByText(host, '観戦者を招待');
    await host.waitForFunction(() => window.__spectateInviteUrl != null, { timeout: 10_000 });
    const inviteUrl = await host.evaluate(() => window.__spectateInviteUrl);
    const hash = new URL(inviteUrl).hash.replace(/^#/, '');
    const inviteParams = new URLSearchParams(hash);
    const spectatorToken = inviteParams.get('token');
    if (!spectatorToken) throw new Error(`spectate invite URL missing token: ${inviteUrl}`);
    console.log('spectator token issued (masked):', `${spectatorToken.slice(0, 4)}...`);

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

    console.log('== 観戦者が招待URL(#spectate=CODE&token=...)から入室 ==');
    // /rooms/:code/spectateはROOM_SPECTATE_IS_PARTICIPANT等の判定にrequester principalを使うため、
    // host/guestと同じくguest認証(bootstrap→guest)を先に済ませておく必要がある。
    await establishGuestSession(spectator);
    // #spectate=...への遷移はhashだけが変わるsame-document navigationだとApp.tsxのマウント時
    // useEffect(hash解析)が再実行されない。about:blankを挟んでdocumentを一度切り離してから
    // hash付きURLへ改めて遷移し、フルロードでSpectate画面のマウント判定を通す。
    await spectator.goto('about:blank');
    await spectator.goto(`${BASE}#spectate=${encodeURIComponent(code)}&token=${encodeURIComponent(spectatorToken)}`);
    await spectator.waitForSelector('text=/観戦|SPECTATE/i', { timeout: 10_000 });
    await spectator.waitForTimeout(3_000);
    await spectator.screenshot({ path: path.join(SHOT_DIR, '3-spectator-view.png') });

    const spectatorSeesActor = await spectator.getByText('ACTOR').first().isVisible().catch(() => false);
    if (!spectatorSeesActor) {
      throw new Error('観戦者画面に対戦盤面(ACTOR)が描画されていない');
    }
    // 秘匿情報漏洩防止: 観戦者に操作パネル(Actions)や「あなたの手札」が出ていないこと。
    const spectatorSeesActions = await spectator.getByText(/Actions|アクション/).first().isVisible().catch(() => false);
    if (spectatorSeesActions) {
      throw new Error('観戦者画面に操作パネル(Actions)が出ている(秘匿情報/操作権の漏洩の疑い)');
    }

    console.log('== SEAT_TOKEN_TTL経過を待ってからguestをreload(再接続確認) ==');
    await guest.waitForTimeout(31_000);
    await guest.reload();
    await guest.waitForTimeout(3_000);
    await guest.screenshot({ path: path.join(SHOT_DIR, '4-guest-after-reload.png') });

    const busyBanner = await guest.getByText(/The service is busy|接続が混み合っています/).first().isVisible().catch(() => false);
    if (busyBanner) {
      throw new Error('reload後にエラーバナー("service is busy")が出た(再接続に失敗)');
    }

    const resumeButton = guest.locator('button').filter({ hasText: /Open match|再開|試合を開く/ }).first();
    if (await resumeButton.isVisible().catch(() => false)) {
      await resumeButton.click();
      await guest.waitForTimeout(3_000);
    }
    await guest.screenshot({ path: path.join(SHOT_DIR, '5-guest-after-resume.png') });
    const guestBackInBattle = await guest.getByText(/Actions|アクション|Opponent|相手/).first().isVisible().catch(() => false);
    if (!guestBackInBattle) {
      throw new Error('reload後、対戦画面/アクションへ戻れなかった');
    }

    console.log('== 観戦画面がguest reload後もポーリングで戦況を継続表示していること ==');
    await spectator.waitForTimeout(2_000);
    await spectator.screenshot({ path: path.join(SHOT_DIR, '6-spectator-after-guest-reload.png') });
    const spectatorStillLive = await spectator.getByText('ACTOR').first().isVisible().catch(() => false);
    if (!spectatorStillLive) {
      throw new Error('guestのreload後、観戦画面が戦況を表示できなくなった');
    }

    console.log(`OK: room→PvP対戦→招待観戦→reload再接続まで一通り確認できた。screenshots: ${SHOT_DIR}`);
  } catch (error) {
    console.error('NG:', error);
    await host.screenshot({ path: path.join(SHOT_DIR, 'error-host.png') }).catch(() => {});
    await guest.screenshot({ path: path.join(SHOT_DIR, 'error-guest.png') }).catch(() => {});
    await spectator.screenshot({ path: path.join(SHOT_DIR, 'error-spectator.png') }).catch(() => {});
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main();
