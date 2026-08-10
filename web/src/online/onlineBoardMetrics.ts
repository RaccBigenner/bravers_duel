/**
 * オンライン対戦盤面（web/src/battle/BoardParts.tsx の Formation・ZoneCol）を
 * 収める箱の実測サイズから、カード幅とパイル幅を逆算する。
 *
 * Battle.tsx の boardMetrics と考え方は同じ（陣形2つぶん＋情報帯＋手札帯を画面の
 * 縦横から逆算する）。ただし Battle.tsx は無改修（回帰リスクゼロ）にする方針のため、
 * ここは独立した実装として複製している。Battle.tsx側の「13サイズの検査」とは無関係
 * ─ このオンライン画面はスクリーンショットで見た目を確認すること。
 *
 * Battle.tsx と違い、ここでは「画面サイズから盤の外側の物を引く」推測をしない。
 * 呼び出し側（OnlineBoard）が ResizeObserver で盤の箱（.ob-board-inner）自体の
 * 実測サイズを渡す。箱のCSS側の高さはページ幅に応じてCSSだけで決まる
 * （PC: 親グリッド行いっぱい / モバイル: vh基準の上限）ため、実測→再計算が
 * 循環しない。
 */
const FORMATION_SPAN = 4.33; // 陣形2つぶんの縦（カード幅の何倍か）
const STRIP_H = 70; // 中央の情報帯
const ACTOR_GAP_BUDGET = 20; // 情報帯にめり込ませないための上乗せ
const MIN_CARD_W = 44; // これ以下には縮めない
const ZONE_VISIBLE = 26; // 山札・AP・トラッシュが箱の内側に見えている幅
const NEAR_MAGNIFY = 1.06; // 手前側の3D遠近ぶんの倍率
const HAND_STRIP_H = 34; // 相手の裏向き手札帯

export interface OnlineBoardMetrics {
  cardW: number;
  pileW: number;
  pileGap: number;
}

export function onlineBoardMetrics(boxH: number, boxW: number): OnlineBoardMetrics {
  const byHeight =
    boxH > 0 ? (boxH - HAND_STRIP_H - STRIP_H - ACTOR_GAP_BUDGET) / FORMATION_SPAN : Infinity;
  const byWidth = boxW > 0 ? (boxW - ZONE_VISIBLE * 2) / (3.2 * NEAR_MAGNIFY) : Infinity;
  const cardW = Math.max(MIN_CARD_W, Math.floor(Math.min(byHeight, byWidth)));

  const pileGap = Math.max(6, Math.round(cardW * 0.1));
  const half = (FORMATION_SPAN / 2) * cardW;
  const pileW = Math.max(28, Math.min(Math.round(cardW * 0.56), Math.floor((half - pileGap * 2) / 3 / 1.4)));

  return { cardW, pileW, pileGap };
}
