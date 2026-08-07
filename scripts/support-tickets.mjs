/**
 * 問い合わせ・意見（G4 Public Online Beta / OLG-406）の純粋ロジック。
 *
 * 仕様: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 3.5「問い合わせ・意見」
 *       docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 2327行「問い合わせ | support_ticket, support_message, support_audit」
 *
 * G4はG2（所持/BP台帳）・G3（PvP room）完了後に着手する方針だが、この機能自体は
 * それらに依存しない。`server/`側のcontroller・DB・認証配線が無い間も、
 * invites.mjs（OLG-115）と同じ考え方でDB・行ロック・APIを持たない決定論的な
 * 判定・整形だけをここへ置く。server/がこの機能に着手する時に
 * `server/src/support/` へそのまま移す想定。
 *
 * プレイヤー通報（block/report、G5 OLG-500系）とはキューも管理画面も別
 * （設計3.5「プレイヤー通報とは別キューにし、管理画面で状態と対応履歴を管理する」）。
 * ここでは問い合わせ・意見だけを扱う。
 */

/** 設計3.5「種別: 不具合、ルール、バランス、UI、アカウント、対戦/取引、要望、その他」 */
export const TICKET_CATEGORIES = [
  'bug',
  'rule',
  'balance',
  'ui',
  'account',
  'match_trade',
  'request',
  'other',
];

/** 設計3.5「返信が必要な問い合わせと、返信不要の意見を分ける」 */
export const TICKET_KINDS = ['response_required', 'feedback_only'];

export const BODY_MIN_LENGTH = 1;
export const BODY_MAX_LENGTH = 4000;

export const SUBMISSION_REJECTION_REASONS = [
  'CATEGORY_INVALID',
  'KIND_INVALID',
  'BODY_EMPTY',
  'BODY_TOO_LONG',
];

/**
 * 送信内容が受理できる形か判定する（存在確認・永続化はしない）。
 * `input.body`は前後空白を除いた長さで判定するが、返す`body`はtrim後の値
 * （保存・表示はtrim後の値を正本にする）。
 */
export function validateTicketSubmission(input) {
  if (!TICKET_CATEGORIES.includes(input?.category)) {
    return { ok: false, reason: 'CATEGORY_INVALID' };
  }
  if (!TICKET_KINDS.includes(input?.kind)) {
    return { ok: false, reason: 'KIND_INVALID' };
  }
  const body = typeof input?.body === 'string' ? input.body.trim() : '';
  if (body.length < BODY_MIN_LENGTH) {
    return { ok: false, reason: 'BODY_EMPTY' };
  }
  if (body.length > BODY_MAX_LENGTH) {
    return { ok: false, reason: 'BODY_TOO_LONG' };
  }
  return { ok: true, body };
}

/** 設計3.5「同意を得てbuild ID、OS、ブラウザ、画面サイズ、locale、通信状態を添付」の対象項目 */
export const OPTIONAL_DIAGNOSTIC_FIELDS = [
  'buildId',
  'os',
  'browser',
  'screenSize',
  'locale',
  'networkStatus',
];

/**
 * 送信前に確認できる診断情報のプレビューを作る
 * （設計3.5「自由記述を送る前に、含まれる診断情報を確認できる」）。
 *
 * `context.matchId`/`context.eventSequence`（対戦中の自動添付情報）は同意の対象外で、
 * 値があれば常に含める。`OPTIONAL_DIAGNOSTIC_FIELDS`は`consent`が真の時だけ含める。
 * クライアントは送信前にこの戻り値をそのままユーザーへ見せられる。
 */
export function buildDiagnosticSnapshot(context, consent) {
  const snapshot = {};
  const ctx = context ?? {};
  if (ctx.matchId != null && ctx.eventSequence != null) {
    snapshot.matchId = ctx.matchId;
    snapshot.eventSequence = ctx.eventSequence;
  }
  if (consent) {
    for (const field of OPTIONAL_DIAGNOSTIC_FIELDS) {
      if (ctx[field] != null) snapshot[field] = ctx[field];
    }
  }
  return snapshot;
}

export const RECEIPT_DIGIT_COUNT = 6;

/**
 * 受付番号を作る（設計3.5「送信後に受付番号を表示する」）。
 * `SUP-YYYYMMDD-######`の形にし、対応する人が電話・チャットで読み上げやすくする。
 * 一意性の担保（DB unique制約・衝突時の再生成）はサーバー側の責務、ここでは形だけ決める。
 *
 * @param randomInt - `[0, 10)`の一様乱数を返す関数（サーバーは暗号学的乱数、テストは決定論的な値を渡す）
 * @param submittedAt - 受付日時の`Date`（呼び出し側が渡す。ここでは現在時刻を読まない）
 */
export function generateReceiptId(randomInt, submittedAt) {
  const y = submittedAt.getUTCFullYear();
  const m = String(submittedAt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(submittedAt.getUTCDate()).padStart(2, '0');
  let digits = '';
  for (let i = 0; i < RECEIPT_DIGIT_COUNT; i++) {
    digits += String(randomInt(10));
  }
  return `SUP-${y}${m}${d}-${digits}`;
}

const RECEIPT_FORMAT_RE = new RegExp(`^SUP-\\d{8}-\\d{${RECEIPT_DIGIT_COUNT}}$`);

/** 受付番号の見た目が正しいか（存在確認はしない） */
export function isValidReceiptIdFormat(receiptId) {
  return typeof receiptId === 'string' && RECEIPT_FORMAT_RE.test(receiptId);
}

/** 通報キューと混ざらないことを明示するための定数（設計3.5） */
export const TICKET_QUEUE = 'support';

/**
 * 検証済みの送信内容から永続化用レコードの雛形を作る
 * （判定はしない。呼び出し側が先に`validateTicketSubmission`を通すこと）。
 */
export function buildTicketRecord({ accountId, category, kind, body, diagnostics, receiptId, submittedAt }) {
  return {
    receiptId,
    accountId,
    category,
    kind,
    body,
    diagnostics: diagnostics ?? {},
    queue: TICKET_QUEUE,
    status: 'open',
    submittedAt,
  };
}
