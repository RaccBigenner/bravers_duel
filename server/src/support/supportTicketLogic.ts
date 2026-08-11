/**
 * 問い合わせ・意見（OLG-406、G4）のserver専用ロジック。
 *
 * 種別/kind判定・診断情報の同意ゲート・受付番号の見た目チェックは`@bravers/protocol`の
 * `validateSupportTicketSubmission`/`buildSupportTicketDiagnosticSnapshot`/
 * `isValidSupportReceiptIdFormat`を使う（clientの送信前プレビューと同じ判定にするため）。
 * ここに残すのは、乱数・DB書き込み前提でclientに置けないもの（受付番号生成）だけ。
 *
 * 仕様: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 3.5「問い合わせ・意見」。
 * 元は`scripts/support-tickets.mjs`（OLG-115と同じ先行順序でDB/認証配線を持たない
 * 決定論的ロジックだけを先に置いたもの）。`server/src/http/supportAccessController.ts`の
 * 実配線時にここへ移した。
 */

export const RECEIPT_DIGIT_COUNT = 6;

/**
 * 受付番号を作る（設計3.5「送信後に受付番号を表示する」）。
 * `SUP-YYYYMMDD-######`の形にし、対応する人が電話・チャットで読み上げやすくする。
 * 一意性の担保（DB unique制約・衝突時の再生成）は呼び出し側（controller）の責務で、
 * ここでは形だけ決める。
 *
 * @param randomInt - `[0, 10)`の一様乱数を返す関数（controllerは暗号学的乱数、テストは決定論的な値を渡す）
 * @param submittedAt - 受付日時の`Date`（呼び出し側が渡す。ここでは現在時刻を読まない）
 */
export function generateReceiptId(randomInt: (exclusiveMax: number) => number, submittedAt: Date): string {
  const y = submittedAt.getUTCFullYear();
  const m = String(submittedAt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(submittedAt.getUTCDate()).padStart(2, '0');
  let digits = '';
  for (let i = 0; i < RECEIPT_DIGIT_COUNT; i++) {
    digits += String(randomInt(10));
  }
  return `SUP-${y}${m}${d}-${digits}`;
}
