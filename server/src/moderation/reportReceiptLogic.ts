/**
 * 通報（OLG-502、G5）の受付番号ロジック。
 *
 * 受付番号の見た目チェックは`@bravers/protocol`の`isValidReportReceiptIdFormat`を使う
 * （clientの表示側とserverの検査側で同じ判定にするため）。ここに残すのは、乱数・DB書き込み
 * 前提でclientに置けないもの（受付番号の生成と、衝突時の再生成）だけ。
 *
 * 仕様: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 3.4「通報」+ 3002行
 * 「report受付番号...を本人が確認できる」。
 * OLG-406（問い合わせ・意見）の`server/src/support/supportTicketLogic.ts`と同じ、
 * DB migration/controller配線より先に決定論的ロジックだけを切り出す先行実装パターン。
 * chat_report/moderation_recordテーブル自体はOLG-501/502未着手のため、実DB書き込みへは
 * まだ配線していない（テーブルができ次第、この関数をそのままcontrollerが呼ぶ設計）。
 */

export const REPORT_RECEIPT_DIGIT_COUNT = 6;

/** `generateUniqueReportReceiptId`が既定で試す最大回数。support ticketと同じ値に揃える。 */
export const MAX_REPORT_RECEIPT_ID_ATTEMPTS = 5;

/**
 * 受付番号を作る（設計3.4通報 + 3002行「report受付番号...を本人が確認できる」）。
 * `RPT-YYYYMMDD-######`の形にする。
 * 一意性の担保（DB unique制約・衝突時の再生成）は呼び出し側の責務で、ここでは形だけ決める
 * （`generateUniqueReportReceiptId`が呼び出し側向けの再生成込みラッパー）。
 *
 * @param randomInt - `[0, 10)`の一様乱数を返す関数（実運用は暗号学的乱数、テストは決定論的な値を渡す）
 * @param submittedAt - 受付日時の`Date`（呼び出し側が渡す。ここでは現在時刻を読まない）
 */
export function generateReportReceiptId(randomInt: (exclusiveMax: number) => number, submittedAt: Date): string {
  const y = submittedAt.getUTCFullYear();
  const m = String(submittedAt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(submittedAt.getUTCDate()).padStart(2, '0');
  let digits = '';
  for (let i = 0; i < REPORT_RECEIPT_DIGIT_COUNT; i++) {
    digits += String(randomInt(10));
  }
  return `RPT-${y}${m}${d}-${digits}`;
}

export interface GenerateUniqueReportReceiptIdResult {
  receiptId: string;
  attempts: number;
}

/**
 * 受付番号を作り、既に使われている（DB unique制約に衝突する）間は新しい番号を作り直す。
 * DB store自体はOLG-501/502未着手のためまだ無く、`isReceiptIdTaken`に呼び出し側の実装
 * （将来はDB unique制約への書き込み結果、テストは固定の集合）を差し込めるようにしてある
 * （`server/src/http/supportAccessController.ts`の`submitWithReceiptRetry`と同じ形）。
 *
 * @param isReceiptIdTaken - 候補の受付番号が既に使われているかを返す（同期・非同期どちらも可）
 * @returns 空いている受付番号が見つかればその番号、`maxAttempts`回試しても衝突し続けたら`null`
 */
export async function generateUniqueReportReceiptId(
  randomInt: (exclusiveMax: number) => number,
  submittedAt: Date,
  isReceiptIdTaken: (candidate: string) => boolean | Promise<boolean>,
  maxAttempts: number = MAX_REPORT_RECEIPT_ID_ATTEMPTS,
): Promise<GenerateUniqueReportReceiptIdResult | null> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const receiptId = generateReportReceiptId(randomInt, submittedAt);
    if (!(await isReceiptIdTaken(receiptId))) {
      return { receiptId, attempts: attempt };
    }
    // 衝突した: 次のループで新しい受付番号(=新しい乱数列)を作って再試行する。
  }
  return null;
}
