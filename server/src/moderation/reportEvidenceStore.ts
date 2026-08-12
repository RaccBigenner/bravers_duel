/**
 * 通報（OLG-502、G5）の証跡保存に使う入力・出力・エラーの型。
 *
 * 設計: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 3.4「通報」。
 * `reportEvidenceSnapshot.ts`が証跡の「固定」（値のdeep copy + freeze、件数・文字数の上限）だけを
 * 決定論ロジックとして決めるのに対し、ここでは固定した証跡を「どう保存するか」の入口の形を決める。
 * chat_reportテーブル自体はG5全体のゲート([[g5-community-release-blocked]]、G2〜G4完了+
 * OLG-500 racc承認が前提)により未着手のため、この型を満たす実装はまずインメモリ版（次のタスク）で
 * 作り、ゲート解除後にSupabase版へ差し替える。`SupportTicketStore`(OLG-406)/
 * `SupabaseSupportTicketStore`と同じ「interfaceを先に決めて複数実装を後から差し込む」形にする。
 *
 * 受付番号(receiptId)の重複防止をこの型でどう表現するか:
 * - 受付番号自体の生成・空き確認の再試行は呼び出し側の責務(`reportReceiptLogic.ts`の
 *   `generateUniqueReportReceiptId`)。ここでの`saveEvidence`は「その受付番号で証跡を1件保存する」
 *   という1回の書き込みだけを担う。
 * - とはいえ、(a)生成側の空き確認と実際の保存の間に別の保存が同じ受付番号を取ってしまう競合
 *   （TOCTOU、「同時送信でも受付番号が重複しない」がここに当たる）や、(b)呼び出し側が同じ保存
 *   呼び出しをそのまま再試行する（通信不安定でレスポンスが届かず保存済みかどうか呼び出し側には
 *   わからない、「同じ内容の再送でも証跡が壊れない」がここに当たる）ケースがあるため、保存自体も
 *   受付番号を一意キーとして扱い、次の3通りの結果を返せるようにする:
 *   - `'saved'`: その受付番号での保存が初めてで、新規に保存できた。
 *   - `'replay'`: 同じ受付番号に、内容も同じ証跡（`reportEvidenceSnapshotsEqual`が真）が既にある
 *     → (b)と同じ保存呼び出しの再試行とみなし、新規保存はせず既存の証跡をそのまま返す
 *     （二重に書き込んで証跡を壊さない）。`ownershipBpLedgerStore.ts`の
 *     `outcome: 'issued' | 'replay'`と同じ考え方をここでも踏襲する。
 *   - `'receipt_conflict'`: 同じ受付番号に、内容が異なる証跡が既にある
 *     → (a)などの理由で受付番号が別の通報と衝突した。既存の証跡は上書きせず保存を拒否する
 *     （証跡を壊さない）。呼び出し側は新しい受付番号を生成して保存し直す
 *     （`generateUniqueReportReceiptId`の再試行ループと同じ形）。
 */

import {
  buildReportEvidenceSnapshot,
  reportEvidenceSnapshotsEqual,
  type BuildReportEvidenceSnapshotInput,
  type ReportEvidenceSnapshot,
} from './reportEvidenceSnapshot';

/** 証跡を1件保存するための入力。証跡の内容(`BuildReportEvidenceSnapshotInput`)に、保存キーとなる受付番号を加えたもの。 */
export interface SaveReportEvidenceInput extends BuildReportEvidenceSnapshotInput {
  readonly receiptId: string;
}

export type SaveReportEvidenceResult =
  | { readonly state: 'saved'; readonly receiptId: string; readonly snapshot: ReportEvidenceSnapshot }
  | { readonly state: 'replay'; readonly receiptId: string; readonly snapshot: ReportEvidenceSnapshot }
  | { readonly state: 'receipt_conflict' };

/**
 * 保存の入口自体が使えない/応答を信用できない場合のエラー。
 * `SaveReportEvidenceResult`（保存が業務として成功/競合したかの判定）とは区別する
 * （`SupportTicketStoreError`と`SupportTicketSubmitResult`の関係と同じ）。
 * `SupportTicketStoreError`と同じ3種類（設定不正・利用不可・応答不正）を踏襲する。
 * インメモリ実装（次のタスク）では基本的に投げない想定で、DB版に差し替える時に備えて型だけ先に決めておく。
 */
export type ReportEvidenceStoreErrorCode =
  | 'REPORT_EVIDENCE_STORE_CONFIG_INVALID'
  | 'REPORT_EVIDENCE_STORE_UNAVAILABLE'
  | 'REPORT_EVIDENCE_STORE_RESPONSE_INVALID';

export class ReportEvidenceStoreError extends Error {
  constructor(public readonly code: ReportEvidenceStoreErrorCode) {
    super(code);
    this.name = 'ReportEvidenceStoreError';
  }
}

/** 証跡保存の入口。インメモリ実装・Supabase実装のどちらもこの形を満たす。 */
export interface ReportEvidenceStore {
  saveEvidence(input: SaveReportEvidenceInput): Promise<SaveReportEvidenceResult>;
}

/**
 * `ReportEvidenceStore`のインメモリ実装。
 * chat_reportテーブル自体はG5ゲート([[g5-community-release-blocked]])未達のため、
 * Supabase版に差し替わるまでの間、単一Worker/DurableObjectのメモリ上に証跡を保持する
 * （プロセス再起動で消える点はSupabase版へ差し替えるまでの既知の制約）。
 *
 * 受付番号(`receiptId`)をMapのキーにし、`SaveReportEvidenceInput`が固定された証跡と
 * 一致するかを`reportEvidenceSnapshotsEqual`で比較して`saved`/`replay`/`receipt_conflict`を
 * 判定する（型のコメントに記した3状態の分岐をそのまま実装したもの）。
 */
export class InMemoryReportEvidenceStore implements ReportEvidenceStore {
  readonly #snapshotsByReceiptId = new Map<string, ReportEvidenceSnapshot>();

  async saveEvidence(input: SaveReportEvidenceInput): Promise<SaveReportEvidenceResult> {
    const snapshot = buildReportEvidenceSnapshot(input);
    const existing = this.#snapshotsByReceiptId.get(input.receiptId);
    if (existing === undefined) {
      this.#snapshotsByReceiptId.set(input.receiptId, snapshot);
      return { state: 'saved', receiptId: input.receiptId, snapshot };
    }
    if (reportEvidenceSnapshotsEqual(existing, snapshot)) {
      // 同じ受付番号・同じ内容の再送: 二重に書き込まず、既に保存済みの証跡をそのまま返す。
      return { state: 'replay', receiptId: input.receiptId, snapshot: existing };
    }
    // 同じ受付番号に内容が異なる証跡が既にある: 既存の証跡は上書きせず保存を拒否する。
    return { state: 'receipt_conflict' };
  }
}
