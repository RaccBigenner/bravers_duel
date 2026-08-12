import { describe, expect, it } from 'vitest';
import { buildReportEvidenceSnapshot, type ReportEvidenceMessage } from '../src/moderation/reportEvidenceSnapshot';
import {
  InMemoryReportEvidenceStore,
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

describe('OLG-502 証跡保存のインメモリ実装(InMemoryReportEvidenceStore)', () => {
  it('未使用の受付番号で保存すると"saved"を返し、証跡を保持する', async () => {
    const store = new InMemoryReportEvidenceStore();

    const result = await store.saveEvidence(input('RPT-20260812-000001'));

    expect(result).toEqual({
      state: 'saved',
      receiptId: 'RPT-20260812-000001',
      snapshot: buildReportEvidenceSnapshot(input('RPT-20260812-000001')),
    });
  });

  it('同じ受付番号・同じ内容で再送すると"replay"を返し、証跡を書き換えない', async () => {
    const store = new InMemoryReportEvidenceStore();
    const saved = await store.saveEvidence(input('RPT-20260812-000001'));

    const result = await store.saveEvidence(input('RPT-20260812-000001'));

    expect(result).toEqual({
      state: 'replay',
      receiptId: 'RPT-20260812-000001',
      snapshot: saved.state === 'saved' ? saved.snapshot : undefined,
    });
  });

  it('同じ受付番号に内容が異なる証跡を保存しようとすると"receipt_conflict"を返し、既存の証跡を上書きしない', async () => {
    const store = new InMemoryReportEvidenceStore();
    await store.saveEvidence(input('RPT-20260812-000001'));
    const conflicting: SaveReportEvidenceInput = { ...input('RPT-20260812-000001'), category: 'spam' };

    const result = await store.saveEvidence(conflicting);
    const replay = await store.saveEvidence(input('RPT-20260812-000001'));

    expect(result).toEqual({ state: 'receipt_conflict' });
    expect(replay).toEqual({
      state: 'replay',
      receiptId: 'RPT-20260812-000001',
      snapshot: buildReportEvidenceSnapshot(input('RPT-20260812-000001')),
    });
  });

  it('受付番号が異なれば別々に保存できる', async () => {
    const store = new InMemoryReportEvidenceStore();

    const first = await store.saveEvidence(input('RPT-20260812-000001'));
    const second = await store.saveEvidence(input('RPT-20260812-000002'));

    expect(first).toEqual({
      state: 'saved',
      receiptId: 'RPT-20260812-000001',
      snapshot: buildReportEvidenceSnapshot(input('RPT-20260812-000001')),
    });
    expect(second).toEqual({
      state: 'saved',
      receiptId: 'RPT-20260812-000002',
      snapshot: buildReportEvidenceSnapshot(input('RPT-20260812-000002')),
    });
  });
});
