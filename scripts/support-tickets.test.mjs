/**
 * 問い合わせ・意見純粋ロジック（support-tickets.mjs）のテスト。
 * 仕様: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 3.5
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BODY_MAX_LENGTH,
  OPTIONAL_DIAGNOSTIC_FIELDS,
  RECEIPT_DIGIT_COUNT,
  TICKET_CATEGORIES,
  TICKET_KINDS,
  TICKET_QUEUE,
  buildDiagnosticSnapshot,
  buildTicketRecord,
  generateReceiptId,
  isValidReceiptIdFormat,
  validateTicketSubmission,
} from './support-tickets.mjs';

function submission(overrides = {}) {
  return { category: 'bug', kind: 'response_required', body: '対戦中にカードが引けません', ...overrides };
}

test('validateTicketSubmission: 正しい入力は受理しtrim後のbodyを返す', () => {
  const result = validateTicketSubmission(submission({ body: '  空白付き本文  ' }));
  assert.deepEqual(result, { ok: true, body: '空白付き本文' });
});

test('validateTicketSubmission: 全種別・全kindを受理する', () => {
  for (const category of TICKET_CATEGORIES) {
    for (const kind of TICKET_KINDS) {
      const result = validateTicketSubmission(submission({ category, kind }));
      assert.equal(result.ok, true, `${category}/${kind}`);
    }
  }
});

test('validateTicketSubmission: 未知の種別はCATEGORY_INVALID', () => {
  assert.deepEqual(validateTicketSubmission(submission({ category: 'unknown' })), {
    ok: false,
    reason: 'CATEGORY_INVALID',
  });
});

test('validateTicketSubmission: categoryが無い/nullでもCATEGORY_INVALID(例外にしない)', () => {
  assert.deepEqual(validateTicketSubmission({}), { ok: false, reason: 'CATEGORY_INVALID' });
  assert.deepEqual(validateTicketSubmission(null), { ok: false, reason: 'CATEGORY_INVALID' });
});

test('validateTicketSubmission: 未知のkindはKIND_INVALID', () => {
  assert.deepEqual(validateTicketSubmission(submission({ kind: 'urgent' })), {
    ok: false,
    reason: 'KIND_INVALID',
  });
});

test('validateTicketSubmission: 空文字・空白のみはBODY_EMPTY', () => {
  assert.deepEqual(validateTicketSubmission(submission({ body: '' })), {
    ok: false,
    reason: 'BODY_EMPTY',
  });
  assert.deepEqual(validateTicketSubmission(submission({ body: '   ' })), {
    ok: false,
    reason: 'BODY_EMPTY',
  });
});

test('validateTicketSubmission: body未指定/非文字列もBODY_EMPTY', () => {
  assert.deepEqual(validateTicketSubmission({ category: 'bug', kind: 'response_required' }), {
    ok: false,
    reason: 'BODY_EMPTY',
  });
  assert.deepEqual(validateTicketSubmission(submission({ body: 123 })), {
    ok: false,
    reason: 'BODY_EMPTY',
  });
});

test('validateTicketSubmission: 上限ちょうどは受理、超過はBODY_TOO_LONG', () => {
  const exact = 'あ'.repeat(BODY_MAX_LENGTH);
  assert.equal(validateTicketSubmission(submission({ body: exact })).ok, true);
  const over = 'あ'.repeat(BODY_MAX_LENGTH + 1);
  assert.deepEqual(validateTicketSubmission(submission({ body: over })), {
    ok: false,
    reason: 'BODY_TOO_LONG',
  });
});

test('buildDiagnosticSnapshot: 同意が無ければ任意項目を含めない', () => {
  const context = { buildId: 'b1', os: 'iOS', browser: 'Safari', screenSize: '390x844', locale: 'ja-JP', networkStatus: '4g' };
  assert.deepEqual(buildDiagnosticSnapshot(context, false), {});
});

test('buildDiagnosticSnapshot: 同意があれば任意項目全てを含める', () => {
  const context = { buildId: 'b1', os: 'iOS', browser: 'Safari', screenSize: '390x844', locale: 'ja-JP', networkStatus: '4g' };
  const snapshot = buildDiagnosticSnapshot(context, true);
  for (const field of OPTIONAL_DIAGNOSTIC_FIELDS) {
    assert.equal(snapshot[field], context[field]);
  }
});

test('buildDiagnosticSnapshot: 対戦中情報は同意に関わらず自動で含む', () => {
  const context = { matchId: 'match-1', eventSequence: 42 };
  assert.deepEqual(buildDiagnosticSnapshot(context, false), { matchId: 'match-1', eventSequence: 42 });
  assert.deepEqual(buildDiagnosticSnapshot(context, true), { matchId: 'match-1', eventSequence: 42 });
});

test('buildDiagnosticSnapshot: matchIdかeventSequenceの片方だけなら対戦情報を含めない', () => {
  assert.deepEqual(buildDiagnosticSnapshot({ matchId: 'match-1' }, false), {});
  assert.deepEqual(buildDiagnosticSnapshot({ eventSequence: 1 }, false), {});
});

test('buildDiagnosticSnapshot: contextが無くても例外にしない', () => {
  assert.deepEqual(buildDiagnosticSnapshot(undefined, true), {});
  assert.deepEqual(buildDiagnosticSnapshot(null, false), {});
});

test('generateReceiptId: 決められた桁数の乱数呼び出しでSUP-YYYYMMDD-######を作る', () => {
  let calls = 0;
  const receiptId = generateReceiptId((max) => {
    calls++;
    assert.equal(max, 10);
    return 0;
  }, new Date(Date.UTC(2026, 7, 7)));
  assert.equal(calls, RECEIPT_DIGIT_COUNT);
  assert.equal(receiptId, 'SUP-20260807-000000');
  assert.ok(isValidReceiptIdFormat(receiptId));
});

test('generateReceiptId: 乱数の戻り値をそのまま桁へ反映する', () => {
  const digits = [1, 2, 3, 4, 5, 6];
  let i = 0;
  const receiptId = generateReceiptId(() => digits[i++], new Date(Date.UTC(2026, 0, 1)));
  assert.equal(receiptId, 'SUP-20260101-123456');
});

test('generateReceiptId: 月・日は2桁ゼロ埋めにする', () => {
  const receiptId = generateReceiptId(() => 0, new Date(Date.UTC(2026, 2, 5)));
  assert.equal(receiptId, 'SUP-20260305-000000');
});

test('isValidReceiptIdFormat: 形が違えば偽', () => {
  for (const bad of ['sup-20260807-000000', 'SUP-2026087-000000', 'SUP-20260807-00000', 'SUP-20260807-0000000', '', null, undefined, 42]) {
    assert.equal(isValidReceiptIdFormat(bad), false, String(bad));
  }
});

test('buildTicketRecord: 検証済み入力からTICKET_QUEUE付きレコードを作る', () => {
  const record = buildTicketRecord({
    accountId: 'acc-1',
    category: 'bug',
    kind: 'response_required',
    body: '本文',
    diagnostics: { matchId: 'match-1', eventSequence: 3 },
    receiptId: 'SUP-20260807-000001',
    submittedAt: '2026-08-07T00:00:00Z',
  });
  assert.deepEqual(record, {
    receiptId: 'SUP-20260807-000001',
    accountId: 'acc-1',
    category: 'bug',
    kind: 'response_required',
    body: '本文',
    diagnostics: { matchId: 'match-1', eventSequence: 3 },
    queue: TICKET_QUEUE,
    status: 'open',
    submittedAt: '2026-08-07T00:00:00Z',
  });
});

test('buildTicketRecord: diagnostics省略時は空オブジェクトになる', () => {
  const record = buildTicketRecord({
    accountId: 'acc-1',
    category: 'other',
    kind: 'feedback_only',
    body: '本文',
    receiptId: 'SUP-20260807-000002',
    submittedAt: '2026-08-07T00:00:00Z',
  });
  assert.deepEqual(record.diagnostics, {});
});

test('TICKET_QUEUE: プレイヤー通報キューと同じ名前にならない', () => {
  assert.equal(TICKET_QUEUE, 'support');
});
