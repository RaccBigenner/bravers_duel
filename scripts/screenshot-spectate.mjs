// OLG-305 残り: 観戦者用Web UI（操作なしの盤面表示）とRoomLobbyの観戦者招待ボタンの
// 見た目確認用スクリーンショット。実サーバーを起動せず、/rooms系エンドポイントだけを
// playwrightでmockし、ビルド済みdistをそのまま表示する（screenshot-quick-match.mjsと同じ形）。
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const BASE_URL = process.argv[2] ?? 'http://localhost:4321/';
const OUT_DIR = path.resolve('screenshots');
mkdirSync(OUT_DIR, { recursive: true });

const CODE = 'ABCDEF';
const SPECTATOR_TOKEN = 'ABCDEFGH23456789';
const MATCH_ID = 'pvp-11111111-1111-4111-8111-111111111111';

const WAITING_PROJECTION_BODY = { type: 'roomSpectatorProjection', projection: null };

const PLAYING_PROJECTION = {
  type: 'matchSpectatorProjection',
  projectionVersion: 1,
  matchId: MATCH_ID,
  revision: 3,
  viewerEventVersion: 1,
  eventSequence: 5,
  contentVersion: 'vol1',
  formatVersionId: 'standard-1',
  turn: 4,
  activePlayer: 1,
  phase: 'play',
  firstPlayer: 0,
  pendingAttack: {
    skillPrintingId: '1-A037-USR',
    value: 3,
    targeting: 'choose',
    noGuard: false,
    attackerSlot: 0,
    suppressRotate: false,
    guard: null,
  },
  field: { printingId: '1-A033-SR', owner: 0 },
  players: [
    {
      player: 0,
      deckCount: 27,
      hand: { visibility: 'hidden', count: 4 },
      trash: [{ printingId: '1-A038-USR' }],
      apCount: 3,
      characters: [
        {
          card: { printingId: '1-A001-LSR' },
          damage: 2,
          addedAttributes: [],
          equipment: { printingId: '1-A025-SR' },
        },
        { card: { printingId: '1-A002-LSR' }, damage: 0, addedAttributes: [], equipment: null },
      ],
      actorSlot: 0,
      skillsUsedThisTurn: 1,
      nextSkillCostDelta: 0,
      nextDrawDelta: 0,
      actorLockUntilTurn: 0,
      incomingDamageReduction: null,
      chargedThisTurn: 1,
    },
    {
      player: 1,
      deckCount: 25,
      hand: { visibility: 'hidden', count: 6 },
      trash: [],
      apCount: 2,
      characters: [
        { card: { printingId: '1-A003-USR' }, damage: 1, addedAttributes: [], equipment: null },
      ],
      actorSlot: 0,
      skillsUsedThisTurn: 0,
      nextSkillCostDelta: 0,
      nextDrawDelta: 0,
      actorLockUntilTurn: 0,
      incomingDamageReduction: null,
      chargedThisTurn: 0,
    },
  ],
  winner: null,
  endReason: null,
  terminal: null,
};

async function withRoomMocks(page, { spectateBody, projectionBody }) {
  await page.route(`**/rooms/${CODE}/spectate`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(spectateBody) }),
  );
  await page.route(`**/rooms/${CODE}/spectate/projection`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(projectionBody) }),
  );
}

async function shootSpectate(browser, viewport, name, projectionBody, waitText) {
  const page = await browser.newPage({ viewport, locale: 'ja-JP' });
  await withRoomMocks(page, {
    spectateBody: {
      type: 'roomSpectate',
      spectatorCount: 3,
      room: { code: CODE, state: 'starting', matchId: MATCH_ID },
    },
    projectionBody,
  });
  await page.goto(`${BASE_URL}#spectate=${CODE}&token=${SPECTATOR_TOKEN}`, { waitUntil: 'networkidle' });
  await page.waitForSelector(`text=${waitText}`);
  await page.screenshot({ path: path.join(OUT_DIR, name) });
  await page.close();
}

async function shootRoomLobbyInvite(browser, viewport, name) {
  const page = await browser.newPage({
    viewport,
    locale: 'ja-JP',
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  await page.route('**/rooms', (route) =>
    route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({
        type: 'room',
        viewerSeat: 'host',
        room: { code: CODE, state: 'waiting_for_guest', hostReady: false, guestReady: false, matchId: null },
      }),
    }),
  );
  await page.route(`**/rooms/${CODE}/spectator-invite`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ type: 'roomSpectatorInvite', code: CODE, spectatorToken: SPECTATOR_TOKEN }),
    }),
  );
  await page.goto(BASE_URL, { waitUntil: 'networkidle' });
  await page.click('button:has-text("友達と対戦")');
  await page.click('button:has-text("ルームを作る")');
  await page.waitForSelector(`text=${CODE}`);
  await page.click('button:has-text("観戦者を招待")');
  await page.waitForSelector('text=観戦URLをコピーしました');
  await page.screenshot({ path: path.join(OUT_DIR, name) });
  await page.close();
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    await shootSpectate(browser, { width: 375, height: 812 }, 'olg-305-spectate-waiting-mobile-375.png', WAITING_PROJECTION_BODY, '対戦の開始を待っています');
    await shootSpectate(browser, { width: 375, height: 812 }, 'olg-305-spectate-playing-mobile-375.png', { type: 'roomSpectatorProjection', projection: PLAYING_PROJECTION }, 'ゲスト');
    await shootSpectate(browser, { width: 1280, height: 800 }, 'olg-305-spectate-playing-desktop-1280.png', { type: 'roomSpectatorProjection', projection: PLAYING_PROJECTION }, 'ゲスト');
    await shootRoomLobbyInvite(browser, { width: 375, height: 812 }, 'olg-305-room-lobby-spectator-invite-mobile-375.png');

    console.log('OK: screenshots written to', OUT_DIR);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('NG:', err);
  process.exitCode = 1;
});
