import { describe, expect, it } from 'vitest';
import { buildReportEvidenceSnapshot, type ReportEvidenceMessage } from '../src/moderation/reportEvidenceSnapshot';
import {
  ReportEvidenceStoreError,
  type ReportEvidenceStore,
  type SaveReportEvidenceInput,
  type SaveReportEvidenceResult,
} from '../src/moderation/reportEvidenceStore';

function message(messageId: string): ReportEvidenceMessage {
  return { messageId, senderId: 'sender-1', body: `body-${messageId}`, postedAtIso: '2026-08-12T00:00:00.000Z' };
}

function input(receiptId: string): SaveReportEvidenceInput {
  return {
    receiptId,
    channel: 'ch-general',
    reporterId: 'reporter-1',
    category: 'abusiveLanguage',
    targetMessage: message('target'),
    contextBefore: [],
    contextAfter: [],
    submittedAt: new Date(Date.UTC(2026, 7, 12, 3, 0, 0)),
  };
}

describe('OLG-502 証跡保存の型(ReportEvidenceStoreError)', () => {
  it('codeとnameを保持しErrorのinstanceになる', () => {
    const error = new ReportEvidenceStoreError('REPORT_EVIDENCE_STORE_UNAVAILABLE');
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe('REPORT_EVIDENCE_STORE_UNAVAILABLE');
    expect(error.name).toBe('ReportEvidenceStoreError');
  });
});

describe('OLG-502 証跡保存の型(ReportEvidenceStore)', () => {
  it('SaveReportEvidenceInputを受けSaveReportEvidenceResultを返す形でinterfaceを実装できる', async () => {
    const calls: SaveReportEvidenceInput[] = [];
    const store: ReportEvidenceStore = {
      async saveEvidence(saveInput) {
        calls.push(saveInput);
        const result: SaveReportEvidenceResult = {
          state: 'saved',
          receiptId: saveInput.receiptId,
          snapshot: buildReportEvidenceSnapshot(saveInput),
        };
        return result;
      },
    };

    const result = await store.saveEvidence(input('RPT-20260812-000001'));

    expect(calls).toEqual([input('RPT-20260812-000001')]);
    expect(result).toEqual({
      state: 'saved',
      receiptId: 'RPT-20260812-000001',
      snapshot: buildReportEvidenceSnapshot(input('RPT-20260812-000001')),
    });
  });

  it("'replay'/'receipt_conflict'もSaveReportEvidenceResultとして表現できる(型チェック)", () => {
    const replay: SaveReportEvidenceResult = {
      state: 'replay',
      receiptId: 'RPT-20260812-000001',
      snapshot: buildReportEvidenceSnapshot(input('RPT-20260812-000001')),
    };
    const conflict: SaveReportEvidenceResult = { state: 'receipt_conflict' };

    expect(replay.state).toBe('replay');
    expect(conflict.state).toBe('receipt_conflict');
  });
});
