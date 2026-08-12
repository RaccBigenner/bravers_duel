/**
 * 通報（OLG-502、G5）の証跡固定ロジック。
 *
 * 設計: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 3.4「通報」
 * 「対象メッセージ、前後の文脈、CH、時刻、送信者、通報者を証跡として固定」。
 * 通報後にチャット原文が削除・編集されても、通報時点の内容がそのまま残るようにするのが目的。
 * `reportReceiptLogic.ts`と同じ理由で、chat_message/chat_reportテーブル自体は
 * G5全体のゲート(G2〜G4完了+OLG-500 racc承認が前提、[[g5-community-release-blocked]])に
 * より未着手のため、DB書き込みより先に「固定」の意味（値のdeep copy + freeze、件数・文字数の
 * 上限）だけを決定論ロジックとして切り出す。
 *
 * 証跡は際限なく肥大化させない:
 * - 前後の文脈は片側`MAX_REPORT_EVIDENCE_CONTEXT_MESSAGES`件までに切り詰める（件数の上限）。
 * - 本文は1件あたり`MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH`文字までに切り詰める（文字数の上限）。
 *   この値はdesign 3.4のCH投稿自体の上限（「1投稿120文字まで」）と同じにしてあるため、
 *   投稿側の検査を通った通常のメッセージが切り詰められることはない。実際に切り詰めが起きるのは、
 *   投稿側の検査をすり抜けた異常系や、将来チャット以外の入力元を証跡化する場合のfail-safeとしての
 *   二重ガードだけ。
 */

import {
  MAX_REPORT_EVIDENCE_CONTEXT_MESSAGES,
  MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH,
} from '@bravers/protocol';

/** チャットログ1件分の最小情報。実際の型は`chat_message`テーブル(OLG-501)ができ次第合わせる。 */
export interface ReportEvidenceMessage {
  readonly messageId: string;
  readonly senderId: string;
  readonly body: string;
  /** メッセージ投稿時刻のISO文字列。 */
  readonly postedAtIso: string;
}

// 対象メッセージの前後、片側に固定できる最大件数・本文1件あたりの最大文字数は、
// clientの送信リクエスト検査(`ReportSubmissionInput`)と値がずれないよう`@bravers/protocol`の
// 定義を再エクスポートする(超過分の扱いはこのファイルの責務: 件数は近い分を残して切り詰め、
// 文字数は末尾を切り捨てるfail-safe。値そのものの由来はprotocol側のコメント参照)。
export { MAX_REPORT_EVIDENCE_CONTEXT_MESSAGES, MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH };

export interface BuildReportEvidenceSnapshotInput {
  readonly channel: string;
  readonly reporterId: string;
  readonly category: string;
  readonly targetMessage: ReportEvidenceMessage;
  /** 対象メッセージより前の文脈。古い→新しい順（対象の直前で終わる）を想定。 */
  readonly contextBefore: readonly ReportEvidenceMessage[];
  /** 対象メッセージより後の文脈。対象の直後から始まる順を想定。 */
  readonly contextAfter: readonly ReportEvidenceMessage[];
  readonly submittedAt: Date;
}

/** 通報として固定された証跡。呼び出し側が保持する元のログ配列を後から書き換えても影響を受けない。 */
export interface ReportEvidenceSnapshot {
  readonly channel: string;
  readonly reporterId: string;
  readonly category: string;
  readonly targetMessage: ReportEvidenceMessage;
  readonly contextBefore: readonly ReportEvidenceMessage[];
  readonly contextAfter: readonly ReportEvidenceMessage[];
  readonly submittedAtIso: string;
}

function truncatedBody(body: string): string {
  if (body.length <= MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH) {
    return body;
  }
  return body.slice(0, MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH);
}

function frozenMessage(message: ReportEvidenceMessage): ReportEvidenceMessage {
  // spreadで元オブジェクトから値をコピーしてからfreezeする（元のオブジェクト参照を保持しない）。
  // 本文はここで文字数の上限に切り詰める。
  return Object.freeze({ ...message, body: truncatedBody(message.body) });
}

/**
 * 通報時点のログを複製・固定して`ReportEvidenceSnapshot`を作る。
 * 文脈は片側`MAX_REPORT_EVIDENCE_CONTEXT_MESSAGES`件までに切り詰める
 * （対象に最も近い分を残す: `contextBefore`は末尾側、`contextAfter`は先頭側）。
 * 各メッセージの本文は`MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH`文字までに切り詰める。
 */
export function buildReportEvidenceSnapshot(
  input: BuildReportEvidenceSnapshotInput,
): ReportEvidenceSnapshot {
  const contextBefore = Object.freeze(
    input.contextBefore
      .slice(Math.max(0, input.contextBefore.length - MAX_REPORT_EVIDENCE_CONTEXT_MESSAGES))
      .map(frozenMessage),
  );
  const contextAfter = Object.freeze(
    input.contextAfter.slice(0, MAX_REPORT_EVIDENCE_CONTEXT_MESSAGES).map(frozenMessage),
  );
  return Object.freeze({
    channel: input.channel,
    reporterId: input.reporterId,
    category: input.category,
    targetMessage: frozenMessage(input.targetMessage),
    contextBefore,
    contextAfter,
    submittedAtIso: input.submittedAt.toISOString(),
  });
}

/** 2つの証跡が同じ内容か（再送が本当に同じ通報か、なりすまし・改変された再送かを見分けるため）。 */
export function reportEvidenceSnapshotsEqual(
  a: ReportEvidenceSnapshot,
  b: ReportEvidenceSnapshot,
): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
