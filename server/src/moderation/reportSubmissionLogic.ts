/**
 * 通報（OLG-502、G5）の送信ロジック: 同時通報・再送でも証跡と受付番号が壊れないことを保証する層。
 *
 * 設計: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 3.4「通報」+ 336-351行の
 * idempotencyKey方式（`POST /matches/npc`と同じ「同一キーの再送は同じ結果へ収束する」考え方）。
 * `server/src/session/npcStartIdempotency.ts`（in-memory台帳）と
 * `server/src/http/supportAccessController.ts`の`submitWithReceiptRetry`（受付番号の衝突時再送）
 * の2つの既存パターンを合成した形にしてある:
 *   - 受付番号(RPT-...)の衝突は`generateReportReceiptId`をやり直して再送する（無関係の通報同士の衝突）
 *   - idempotencyKeyの一致は「同じ通報の再送」とみなし、証跡を増やさず既存の受付番号を返す
 *
 * chat_report テーブル自体はOLG-501未着手のため、ここでは`ReportSubmissionStore`という
 * DB unique制約を模した最小interfaceだけを定義し、実装はテスト用のin-memory storeで検証する
 * （テーブルができ次第、`SupportTicketStore`と同じ形でSupabase RPCへ差し替える設計）。
 */

import {
  MAX_REPORT_RECEIPT_ID_ATTEMPTS,
  generateReportReceiptId,
} from './reportReceiptLogic';
import { reportEvidenceSnapshotsEqual, type ReportEvidenceSnapshot } from './reportEvidenceSnapshot';

export interface ReportSubmissionInput {
  /** クライアントが通報操作ごとに払い出すキー。同一キーの再送は同じ通報とみなす。 */
  idempotencyKey: string;
  evidence: ReportEvidenceSnapshot;
}

export interface ReportRecord {
  receiptId: string;
  idempotencyKey: string;
  evidence: ReportEvidenceSnapshot;
}

export type ReportSubmitOutcome =
  | { state: 'created'; record: ReportRecord }
  /** 同じidempotencyKey・同じ証跡の再送。証跡は増やさず、最初に発行した受付番号をそのまま返す。 */
  | { state: 'replay'; record: ReportRecord }
  /** 同じidempotencyKeyだが証跡の中身が違う（改変された再送・キーの使い回し）。fail closedで拒否する。 */
  | { state: 'key_conflict' }
  /** 受付番号が上限回数まで衝突し続けた（極めて起こりにくいが打ち切る）。 */
  | { state: 'receipt_exhausted' };

export type ReportStoreInsertResult = 'inserted' | 'idempotency_conflict' | 'receipt_conflict';

/**
 * DB unique制約(idempotency_key・receipt_id)を模したstore interface。
 * `insert`は「findで見つからなかった直後に、別の同時実行が先に書き込んだ」場合に
 * `idempotency_conflict`/`receipt_conflict`を返せるようにしてある（真の並行実行を表現するため）。
 */
export interface ReportSubmissionStore {
  findByIdempotencyKey(key: string): Promise<ReportRecord | null>;
  insert(record: ReportRecord): Promise<ReportStoreInsertResult>;
}

/**
 * 通報を送信する。同時通報や再送でも:
 *   - 別の通報同士は受付番号が衝突しない（衝突したら新しい受付番号で再試行する）
 *   - 同じ通報の再送（同一idempotencyKey・同一証跡）は証跡を増やさず、同じ受付番号に収束する
 *   - 同一idempotencyKeyで証跡だけ違う再送は拒否する（fail closed、証跡の改ざんを許さない）
 */
export async function submitReportWithReceiptRetry(
  store: ReportSubmissionStore,
  input: ReportSubmissionInput,
  randomInt: (exclusiveMax: number) => number,
  submittedAt: Date,
  maxAttempts: number = MAX_REPORT_RECEIPT_ID_ATTEMPTS,
): Promise<ReportSubmitOutcome> {
  const existing = await store.findByIdempotencyKey(input.idempotencyKey);
  if (existing) return replayOrConflict(existing, input.evidence);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const receiptId = generateReportReceiptId(randomInt, submittedAt);
    const record: ReportRecord = {
      receiptId,
      idempotencyKey: input.idempotencyKey,
      evidence: input.evidence,
    };
    const result = await store.insert(record);
    if (result === 'inserted') return { state: 'created', record };

    if (result === 'idempotency_conflict') {
      // 自分のfindByIdempotencyKeyの直後に、同時に送られたもう1件が先にidempotencyKeyを
      // 使い切っていた（真の同時通報の再送）。その勝者を読み直して同じ結果へ収束させる。
      const winner = await store.findByIdempotencyKey(input.idempotencyKey);
      if (!winner) return { state: 'receipt_exhausted' }; // 理論上到達しないが安全側に倒す
      return replayOrConflict(winner, input.evidence);
    }
    // result === 'receipt_conflict': 受付番号だけが無関係の別通報とぶつかった。
    // 次のループで新しい乱数列から受付番号を作り直して再送する。
  }
  return { state: 'receipt_exhausted' };
}

function replayOrConflict(
  existing: ReportRecord,
  evidence: ReportEvidenceSnapshot,
): ReportSubmitOutcome {
  return reportEvidenceSnapshotsEqual(existing.evidence, evidence)
    ? { state: 'replay', record: existing }
    : { state: 'key_conflict' };
}
