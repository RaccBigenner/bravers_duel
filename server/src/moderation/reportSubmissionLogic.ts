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

import { parseReportSubmissionResponse, type ReportSubmissionResponse } from '@bravers/protocol';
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

/**
 * 証跡の保存(`submitReportWithReceiptRetry`)が終わった直後に、通報者へそのまま返す
 * レスポンスを組み立てる。設計3.4「report受付番号...を本人が確認できる」の通り、
 * 新規保存(`'created'`)・同一内容の再送(`'replay'`)のどちらも保存済みの受付番号を
 * 即座に返してよいので、両方をこの1関数で処理する
 * (`supportAccessController.ts`の`submitWithReceiptRetry`+`parseSupportTicketResponse`と同じ形)。
 *
 * `'key_conflict'`/`'receipt_exhausted'`は保存できていない失敗状態なので、
 * 受付番号を持たずここではレスポンスを組み立てず`null`を返す
 * （呼び出し側がエラー応答を組み立てる責務、`SupportTicketResponse`系と同じ分離）。
 */
export function buildReportSubmissionResponse(
  outcome: ReportSubmitOutcome,
): ReportSubmissionResponse | null {
  if (outcome.state !== 'created' && outcome.state !== 'replay') return null;
  return parseReportSubmissionResponse({
    type: 'reportSubmission',
    receiptId: outcome.record.receiptId,
    category: outcome.record.evidence.category,
  });
}

/**
 * `ReportSubmissionStore`のインメモリ実装。
 *
 * chat_reportテーブル自体はG5ゲート([[g5-community-release-blocked]])未達のため未着手だが、
 * そのテーブルが持つ想定の2つのunique制約(`idempotency_key`列・`receipt_id`列)を
 * `idempotencyKey`をキーにした`Map`1つで表現する（`receiptId`は値の中に含まれるので、
 * 衝突検査は`#usedReceiptIds`という別のSetで行う）。受付番号と証跡(`ReportRecord`)は
 * この1つのMapエントリに常に一緒に書き込まれる。「受付番号と通報証跡をまとめて保存する」を
 * 満たすのはこの1点だけの書き込みそのもの: 受付番号だけ・証跡だけを別々に保存する経路はない。
 *
 * `submitReportWithReceiptRetry`はこのstoreを介してのみ状態を読み書きするため、
 * このクラス単体では受付番号の再試行・replay判定などの業務ロジックを持たない
 * （`findByIdempotencyKey`+`insert`の素直な実装のみ）。
 *
 * `find`/`insert`の間に`await Promise.resolve()`を挟むのは、`Promise.all`で同時に呼んだ
 * 2つの`submitReportWithReceiptRetry`が「findが両方とも空振りしてからinsertし合う」という
 * 真の同時実行と同じ順序で動くようにするため（DB版でも起こりうる競合をテストで再現するため、
 * わざと1マイクロタスク遅らせてある）。
 */
export class InMemoryReportSubmissionStore implements ReportSubmissionStore {
  readonly #byIdempotencyKey = new Map<string, ReportRecord>();
  readonly #usedReceiptIds = new Set<string>();

  async findByIdempotencyKey(key: string): Promise<ReportRecord | null> {
    await Promise.resolve();
    return this.#byIdempotencyKey.get(key) ?? null;
  }

  async insert(record: ReportRecord): Promise<ReportStoreInsertResult> {
    await Promise.resolve();
    if (this.#byIdempotencyKey.has(record.idempotencyKey)) return 'idempotency_conflict';
    if (this.#usedReceiptIds.has(record.receiptId)) return 'receipt_conflict';
    this.#byIdempotencyKey.set(record.idempotencyKey, record);
    this.#usedReceiptIds.add(record.receiptId);
    return 'inserted';
  }

  /**
   * 受付番号から証跡を引く。DB版では通報の再確認・調査画面で使う想定の読み取り専用の入口
   * （`insert`とは別に公開し、「受付番号と証跡が本当にひとまとまりで保存されているか」を
   * idempotencyKeyを知らない側からも検証できるようにする）。
   */
  findByReceiptId(receiptId: string): ReportRecord | null {
    for (const record of this.#byIdempotencyKey.values()) {
      if (record.receiptId === receiptId) return record;
    }
    return null;
  }

  get recordCount(): number {
    return this.#byIdempotencyKey.size;
  }
}

/**
 * 証跡の保存(`submitReportWithReceiptRetry`)が終わった直後に、通報者へそのまま返す
 * レスポンスを組み立てる。設計3.4「report受付番号...を本人が確認できる」の通り、
 * 新規保存(`'created'`)・同一内容の再送(`'replay'`)のどちらも保存済みの受付番号を
 * 即座に返してよいので、両方をこの1関数で処理する
 * (`supportAccessController.ts`の`submitWithReceiptRetry`+`parseSupportTicketResponse`と同じ形)。
 *
 * `'key_conflict'`/`'receipt_exhausted'`は保存できていない失敗状態なので、
 * 受付番号を持たずここではレスポンスを組み立てず`null`を返す
 * （呼び出し側がエラー応答を組み立てる責務、`SupportTicketResponse`系と同じ分離）。
 */
export function buildReportSubmissionResponse(
  outcome: ReportSubmitOutcome,
): ReportSubmissionResponse | null {
  if (outcome.state !== 'created' && outcome.state !== 'replay') return null;
  return parseReportSubmissionResponse({
    type: 'reportSubmission',
    receiptId: outcome.record.receiptId,
    category: outcome.record.evidence.category,
  });
}
