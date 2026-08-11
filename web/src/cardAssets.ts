/**
 * カードデザイン用の素材マッピング（旧プロトタイプの card_widget.dart を移植）
 */
import type { Attribute, Card, CharacterCard, Rarity } from '@bravers/engine';
import { RARITIES } from '@bravers/engine';
import kiraTexture from './assets/kira_diamond.webp';

/**
 * カード画像の版番号（管理画面だけが設定する）。
 * 管理画面は画像を差し替えるので、URL に版番号を付けて
 * 「変わった時だけ取り直す」ようにしないと一覧が重い。
 * ゲーム側は設定しないので、これまで通りのURLになる。
 */
let imageRevisions: Record<string, string> = {};
export function setImageRevisions(map: Record<string, string>): void {
  imageRevisions = map;
}

export const IMG = (name: string) => {
  const rev = imageRevisions[name];
  return `${import.meta.env.BASE_URL}card_images/${name}.webp${rev ? `?v=${rev}` : ''}`;
};
/** AI生成し直した透過PNGのアイコン素材（ハート・ダイヤなど） */
export const IMG_PNG = (name: string) => `${import.meta.env.BASE_URL}card_images/${name}.png`;

/** レアリティ → 外枠の背景画像 */
export function frameImage(rarity: Rarity): string {
  switch (rarity) {
    case 'LSR': return IMG('background_frame_diamond');
    case 'USR': return IMG('background_frame_wave');
    case 'SSR': return IMG('background_frame_black');
    case 'SR': return IMG('background_frame_gold');
    case 'R': return IMG('background_frame_metal');
    case 'UC': return IMG('background_frame_ripple');
    default: return IMG('background_frame_ripple');
  }
}

/** レアリティ → 内側の背景画像（高レアは画像が全面に出るので無し） */
export function innerImage(rarity: Rarity): string | null {
  switch (rarity) {
    case 'C': return IMG('inner_background_grey');
    case 'UC': return IMG('inner_background_darkgrey');
    case 'R': return IMG('inner_background_red');
    // SR は緑をやめて黒銀（ヘアライン）にした。R とは色ではなく
    // 「無地のマットか、磨いた金属面か」で差がつくので、画面の色味に左右されない
    case 'SR': return IMG('inner_background_gunmetal');
    default: return null;
  }
}

/** レアリティ → 画像フレームのグラデーション（CSS） */
export function rarityGradient(rarity: Rarity): string | null {
  switch (rarity) {
    case 'C':
      return 'linear-gradient(135deg, #eeeeee, #f8f8f8, #dcdcdc)';
    case 'R':
      return 'linear-gradient(135deg, #D9D9D9, #BFBFBF, #EEEEEE)';
    case 'SR':
      return 'linear-gradient(135deg, #FFF8DC, #FFD700, #FFE135)';
    case 'USR':
      return 'linear-gradient(135deg, red, orange, yellow, green, blue, indigo, purple)';
    default:
      return null;
  }
}

/** スキルの値プレート（AI生成の新素材。C=通常 / UC・R=銀 / それ以上=金） */
export function skillPlate(rarity: Rarity): string {
  const grade = rarity === 'C' ? 'normal' : rarity === 'UC' || rarity === 'R' ? 'silver' : 'gold';
  return IMG_PNG(`plate_${grade}`);
}

/** フィールドカードのタイトル帯（AI生成の新素材。R=銀 / SR=金） */
export function fieldTitlePlate(rarity: Rarity): string {
  return IMG_PNG(rarity === 'R' ? 'field_title_silver' : 'field_title_gold');
}

/** 数字・英字ラベル用フォント（ファンタジー調） */
export const NUM_FONT = "'Cinzel', 'Murecho', serif";
/** フレーバーテキスト用フォント */
export const FLAVOR_FONT = "'Shippori Mincho', serif";

export function valueTypeLabel(valueType: string): string {
  switch (valueType) {
    case 'attack': return 'ATTACK';
    case 'guard': return 'GUARD';
    case 'heal': return 'HEAL';
    default: return 'SUPPORT';
  }
}

/** 画像が全面に敷かれるレアリティ（キャラクター用） */
export function isFullArt(rarity: Rarity): boolean {
  return rarity === 'USR' || rarity === 'SSR' || rarity === 'LSR';
}

// ---- 属性 → 装飾色（デッキ箱の縁・帯などカード絵に紐づく演出用） -------------

/** 属性ごとの装飾色（濃淡2色）。カード絵の配色と同じ扱いなので、UI共通パレットとは別に決めてよい */
const ATTRIBUTE_COLOR: Record<Attribute, readonly [string, string]> = {
  斬: ['#e0555a', '#7a2226'],
  突: ['#5a78e0', '#22307a'],
  打: ['#e0a35a', '#7a521f'],
  射: ['#5ac97a', '#1f6b3a'],
  飛: ['#5ac9c9', '#1f6b6b'],
  炎: ['#ff7a3a', '#8a2e0f'],
  氷: ['#5ecbf2', '#1a5878'],
  雷: ['#e0c840', '#7a6512'],
  風: ['#78d9a8', '#1f6b4b'],
  土: ['#b4834a', '#5f421f'],
  木: ['#7ac25a', '#33611f'],
  聖: ['#e8d08a', '#7a672f'],
  闇: ['#8a5ad0', '#3a1f6b'],
  竜: ['#c04a4a', '#5a1a1a'],
  獣: ['#c98a4a', '#5f3a17'],
  補: ['#4ac9b0', '#1a6b5a'],
  守: ['#7a8bb0', '#33415f'],
};

/** 属性→装飾色（[明, 暗]）。未知の属性・属性なしは既定のグレー系を返す */
export function attributeColor(attribute: Attribute | undefined): readonly [string, string] {
  if (attribute && attribute in ATTRIBUTE_COLOR) return ATTRIBUTE_COLOR[attribute];
  return ['#8a93b0', '#3a4058'];
}

/** カード群の中から「表紙」に使う1枚を選ぶ（キャラクターの中で最もレアリティが高いもの） */
export function pickCoverCharacter(cards: Card[]): CharacterCard | null {
  let best: CharacterCard | null = null;
  for (const card of cards) {
    if (card.type !== 'character') continue;
    if (!best || RARITIES.indexOf(card.rarity) > RARITIES.indexOf(best.rarity)) best = card;
  }
  return best;
}

// ---- キラ（ホロ）加工 ------------------------------------------------------

/**
 * 第1弾の USR は、キラのテクスチャが**カード絵そのものに描き込まれている**
 * （`assets/card_images/1-A003-USR.webp` 等。別レイヤーではない）。
 * 第2弾以降は絵に描き込まず、ここで1枚のテクスチャを重ねて出す。
 * こうするとカードごとの質感のばらつきが無くなり、後から強さも一括で変えられる。
 *
 * **第1弾に掛けると二重掛けになる**ので、vol で必ず切り分けること。
 */
const KIRA_FROM_VOL = 2;

/**
 * キラを掛けるレアリティ。
 * LSR は枠そのものがこの絵柄なので掛けない。SSR は社長判断で対象外（2026-07-26）。
 */
const KIRA_RARITIES: readonly Rarity[] = ['USR'];

/**
 * そのカードに重ねるキラのテクスチャ。掛けないカードは null。
 * 種類（キャラ／スキル／装備／フィールド）は問わず、レアリティだけで決まる。
 */
export function kiraOverlay(card: Pick<Card, 'rarity'> & { vol: number }): string | null {
  if (card.vol < KIRA_FROM_VOL) return null; // 第1弾は絵に焼き込み済み
  return KIRA_RARITIES.includes(card.rarity) ? kiraTexture : null;
}
