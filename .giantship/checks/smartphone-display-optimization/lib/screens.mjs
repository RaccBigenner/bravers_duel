// 検査対象の画面一覧と、そこへの到達手順(クリック操作)。
//
// bravers_duel の web はSPA(URLルーティングを持たず、Appのstateで画面を切り替える)なので、
// 「この画面を機械的に開く」= 「ホームから決まったボタンを順番にクリックする」。
// ここに無い画面(Battle本編・OnlineBattle対局中など)は、実プレイ操作やサーバー側の
// 状態が要るため自動化していない。manual.md に目視確認として残す。
//
// 画面が増えた/ボタン文言が変わった場合はここを追従させること。

/**
 * @typedef {{ id: string, label: string, enter: (page: import('playwright').Page) => Promise<void> }} ScreenDef
 */

/** @type {ScreenDef[]} */
export const SCREENS = [
  {
    id: 'home',
    label: 'ホーム',
    enter: async () => {
      // page.goto直後がホームなので何もしない
    },
  },
  {
    id: 'gallery',
    label: 'カード一覧',
    enter: async (page) => {
      await page.locator('button.big-btn', { hasText: 'カード一覧' }).click();
    },
  },
  {
    id: 'rulesModal',
    label: 'あそびかた(モーダル)',
    enter: async (page) => {
      await page.locator('button.big-btn', { hasText: 'あそびかた' }).click();
    },
  },
  {
    id: 'deckSelect',
    label: 'デッキ選択(バトル準備)',
    enter: async (page) => {
      await page.locator('button.big-btn.primary').click();
    },
  },
  {
    id: 'deckBuilder',
    label: 'デッキ構築',
    enter: async (page) => {
      await page.locator('button.big-btn.primary').click();
      await page.locator('button.deck-tile.build').click();
    },
  },
  {
    id: 'roomLobby',
    label: '友達と対戦(招待ルーム入口)',
    enter: async (page) => {
      await page.locator('button.big-btn', { hasText: '友達と対戦' }).click();
    },
  },
  {
    id: 'quickMatch',
    label: 'クイック対戦(入口)',
    enter: async (page) => {
      await page.locator('button.big-btn', { hasText: 'クイック対戦' }).click();
    },
  },
  {
    id: 'duelSpace',
    label: 'デュエルスペース(入口)',
    enter: async (page) => {
      await page.locator('button.big-btn', { hasText: 'デュエルスペース' }).click();
    },
  },
];

/** 横持ち案内・PC/タブレット枠チェックなど「全画面で見るまでもない」項目を代表して見る画面 */
export const REPRESENTATIVE_SCREEN_IDS = ['home', 'gallery', 'roomLobby'];
