import { describe, expect, it } from 'vitest';
import {
  MAX_REPORT_EVIDENCE_CONTEXT_MESSAGES,
  MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH,
  buildReportEvidenceSnapshot,
  reportEvidenceSnapshotsEqual,
  type ReportEvidenceMessage,
} from '../src/moderation/reportEvidenceSnapshot';

function message(messageId: string, senderId = 'sender-1', body = `body-${messageId}`): ReportEvidenceMessage {
  return { messageId, senderId, body, postedAtIso: '2026-08-12T00:00:00.000Z' };
}

const baseInput = {
  channel: 'ch-general',
  reporterId: 'reporter-1',
  category: 'abusiveLanguage',
  targetMessage: message('target'),
  contextBefore: [],
  contextAfter: [],
  submittedAt: new Date(Date.UTC(2026, 7, 12, 3, 0, 0)),
};

describe('OLG-502 通報の証跡固定(buildReportEvidenceSnapshot)', () => {
  it('対象メッセージ・CH・時刻・送信者・通報者を証跡として固定する', () => {
    const snapshot = buildReportEvidenceSnapshot(baseInput);
    expect(snapshot).toEqual({
      channel: 'ch-general',
      reporterId: 'reporter-1',
      category: 'abusiveLanguage',
      targetMessage: message('target'),
      contextBefore: [],
      contextAfter: [],
      submittedAtIso: '2026-08-12T03:00:00.000Z',
    });
  });

  it('固定後の証跡は書き換えられない(freeze)', () => {
    const snapshot = buildReportEvidenceSnapshot(baseInput);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.targetMessage)).toBe(true);
    expect(Object.isFrozen(snapshot.contextBefore)).toBe(true);
    expect(() => {
      (snapshot as { channel: string }).channel = 'tampered';
    }).toThrow();
  });

  it('元のログ配列を通報後に書き換えても、既に固定した証跡には影響しない', () => {
    const before = [message('b1'), message('b2')];
    const snapshot = buildReportEvidenceSnapshot({ ...baseInput, contextBefore: before });
    // 元のログが後から編集・削除されても(たとえば配列を書き換えても)証跡側は独立している。
    before.push(message('b3-added-later'));
    before[0] = message('b1-edited-later');
    expect(snapshot.contextBefore).toEqual([message('b1'), message('b2')]);
  });

  it('文脈は片側MAX_REPORT_EVIDENCE_CONTEXT_MESSAGES件までに切り詰め、対象に近い分を残す(件数の上限)', () => {
    const many = Array.from({ length: MAX_REPORT_EVIDENCE_CONTEXT_MESSAGES + 5 }, (_, i) =>
      message(`before-${i}`),
    );
    const snapshot = buildReportEvidenceSnapshot({ ...baseInput, contextBefore: many });
    expect(snapshot.contextBefore).toHaveLength(MAX_REPORT_EVIDENCE_CONTEXT_MESSAGES);
    // 対象の直前に一番近い(末尾側)分を残す
    expect(snapshot.contextBefore[snapshot.contextBefore.length - 1]?.messageId).toBe(
      `before-${MAX_REPORT_EVIDENCE_CONTEXT_MESSAGES + 4}`,
    );

    const manyAfter = Array.from({ length: MAX_REPORT_EVIDENCE_CONTEXT_MESSAGES + 5 }, (_, i) =>
      message(`after-${i}`),
    );
    const snapshotAfter = buildReportEvidenceSnapshot({ ...baseInput, contextAfter: manyAfter });
    expect(snapshotAfter.contextAfter).toHaveLength(MAX_REPORT_EVIDENCE_CONTEXT_MESSAGES);
    // 対象の直後に一番近い(先頭側)分を残す
    expect(snapshotAfter.contextAfter[0]?.messageId).toBe('after-0');
  });

  it('本文がMAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH文字以内ならそのまま固定する(文字数の上限)', () => {
    const body = 'あ'.repeat(MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH);
    const snapshot = buildReportEvidenceSnapshot({
      ...baseInput,
      targetMessage: message('target', 'sender-1', body),
    });
    expect(snapshot.targetMessage.body).toBe(body);
    expect(snapshot.targetMessage.body).toHaveLength(MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH);
  });

  it('対象メッセージの本文がMAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH文字を超えたら切り詰める(文字数の上限)', () => {
    const overLong = 'あ'.repeat(MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH + 50);
    const snapshot = buildReportEvidenceSnapshot({
      ...baseInput,
      targetMessage: message('target', 'sender-1', overLong),
    });
    expect(snapshot.targetMessage.body).toHaveLength(MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH);
    expect(snapshot.targetMessage.body).toBe(overLong.slice(0, MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH));
  });

  it('前後文脈の各メッセージの本文もそれぞれ独立に切り詰める(文字数の上限)', () => {
    const overLong = 'x'.repeat(MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH + 1);
    const snapshot = buildReportEvidenceSnapshot({
      ...baseInput,
      contextBefore: [message('b1', 'sender-1', overLong)],
      contextAfter: [message('a1', 'sender-1', overLong), message('a2')],
    });
    expect(snapshot.contextBefore[0]?.body).toHaveLength(MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH);
    expect(snapshot.contextAfter[0]?.body).toHaveLength(MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH);
    expect(snapshot.contextAfter[1]?.body).toBe('body-a2'); // 短い本文は影響を受けない
  });
});

describe('OLG-502 reportEvidenceSnapshotsEqual', () => {
  it('同じ内容の証跡はtrue', () => {
    const a = buildReportEvidenceSnapshot(baseInput);
    const b = buildReportEvidenceSnapshot({ ...baseInput });
    expect(reportEvidenceSnapshotsEqual(a, b)).toBe(true);
  });

  it('対象メッセージの本文が違えばfalse(改変された再送を見分けられる)', () => {
    const a = buildReportEvidenceSnapshot(baseInput);
    const b = buildReportEvidenceSnapshot({
      ...baseInput,
      targetMessage: { ...message('target'), body: 'tampered' },
    });
    expect(reportEvidenceSnapshotsEqual(a, b)).toBe(false);
  });

  it('通報者が違えばfalse', () => {
    const a = buildReportEvidenceSnapshot(baseInput);
    const b = buildReportEvidenceSnapshot({ ...baseInput, reporterId: 'reporter-2' });
    expect(reportEvidenceSnapshotsEqual(a, b)).toBe(false);
  });
});
