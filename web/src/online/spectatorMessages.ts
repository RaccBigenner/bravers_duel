import type { OnlineLocale } from './recoveryMessages';

/**
 * OLG-305 残り: 観戦画面(Spectate.tsx)専用の文言。onlineBattleMessages.tsのyou/opponentは
 * 「操作している本人」を前提にした語なので観戦者には使わず、host/guest(観戦者には対戦者名を
 * 出さない設計、docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 4.6)専用の語を別に持つ。
 */
const jaJP = {
  title: '観戦',
  back: '‹ ホームへ戻る',
  host: 'ホスト',
  guest: 'ゲスト',
  spectatorCount: (count: number) => `観戦者 ${count}人`,
  waitingForMatch: '対戦の開始を待っています…',
  connecting: '観戦の準備をしています…',
  matchEnded: 'この対戦は終了しました。',
  roomGone: 'このルームは見つかりません。招待URLの期限切れか入力ミスの可能性があります。',
  tokenInvalid: '観戦用の招待URLが無効です。ホストから最新のURLをもらってください。',
  isParticipant: '対戦者本人はこの試合を観戦できません。',
  full: 'この試合の観戦者はすでに定員（20人）に達しています。',
  unavailable: '通信エラーが発生しました。もう一度お試しください。',
  deck: '山札',
  hand: '手札',
  trash: 'トラッシュ',
  ap: 'AP',
  characters: 'キャラクター',
  damage: 'ダメージ',
  equipment: '装備',
  field: 'フィールド',
  noField: 'フィールドなし',
  hiddenHand: '非公開',
  turn: 'ターン',
  phase: 'フェーズ',
  activePlayer: '手番',
  result: '結果',
} as const;

const en = {
  title: 'Spectate',
  back: '‹ Return home',
  host: 'Host',
  guest: 'Guest',
  spectatorCount: (count: number) => `${count} watching`,
  waitingForMatch: 'Waiting for the match to start…',
  connecting: 'Getting ready to spectate…',
  matchEnded: 'This match has ended.',
  roomGone: 'This room could not be found. The invite link may have expired or is mistyped.',
  tokenInvalid: 'This spectator invite link is invalid. Ask the host for a fresh link.',
  isParticipant: 'Players in this match cannot spectate it.',
  full: 'This match already has the maximum number of spectators (20).',
  unavailable: 'A connection error occurred. Please try again.',
  deck: 'Deck',
  hand: 'Hand',
  trash: 'Trash',
  ap: 'AP',
  characters: 'Characters',
  damage: 'Damage',
  equipment: 'Equipment',
  field: 'Field',
  noField: 'No field in play',
  hiddenHand: 'Hidden',
  turn: 'Turn',
  phase: 'Phase',
  activePlayer: 'Active player',
  result: 'Result',
} as const satisfies Record<keyof typeof jaJP, unknown>;

const messages = { 'ja-JP': jaJP, en } as const satisfies Record<OnlineLocale, Record<keyof typeof jaJP, unknown>>;

export function spectatorMessages(locale: OnlineLocale): (typeof messages)['ja-JP'] | (typeof messages)['en'] {
  return messages[locale];
}
