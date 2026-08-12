import { describe, expect, it } from 'vitest';
import { isValidReportReceiptIdFormat } from '@bravers/protocol';
import { buildReportEvidenceSnapshot } from '../src/moderation/reportEvidenceSnapshot';
import {
  submitReportWithReceiptRetry,
  type ReportRecord,
  type ReportStoreInsertResult,
  type ReportSubmissionStore,
} from '../src/moderation/reportSubmissionLogic';

const submittedAt = new Date(Date.UTC(2026, 7, 12, 3, 0, 0));

function evidence(reporterId: string, targetMessageId = 'msg-1') {
  return buildReportEvidenceSnapshot({
    channel: 'ch-general',
    reporterId,
    category: 'abusiveLanguage',
    targetMessage: {
      messageId: targetMessageId,
      senderId: 'sender-1',
      body: 'body',
      postedAtIso: '2026-08-12T02:59:00.000Z',
    },
    contextBefore: [],
    contextAfter: [],
    submittedAt,
  });
}

/**
 * DB unique制約(idempotency_key・receipt_id)を模したin-memory store。
 * findとinsertの間に`await Promise.resolve()`を挟むことで、`Promise.all`で同時に呼んだ
 * 2つの`submitReportWithReceiptRetry`が「findが両方とも空振りしてからinsertし合う」という
 * 真の同時実行と同じ順序で動くようにしてある。
 */
class InMemoryReportSubmissionStore implements ReportSubmissionStore {
  private readonly byKey = new Map<string, ReportRecord>();
  private readonly usedReceiptIds = new Set<string>();
  insertCalls = 0;

  async findByIdempotencyKey(key: string): Promise<ReportRecord | null> {
    await Promise.resolve();
    return this.byKey.get(key) ?? null;
  }

  async insert(record: ReportRecord): Promise<ReportStoreInsertResult> {
    await Promise.resolve();
    this.insertCalls++;
    if (this.byKey.has(record.idempotencyKey)) return 'idempotency_conflict';
    if (this.usedReceiptIds.has(record.receiptId)) return 'receipt_conflict';
    this.byKey.set(record.idempotencyKey, record);
    this.usedReceiptIds.add(record.receiptId);
    return 'inserted';
  }

  get recordCount(): number {
    return this.byKey.size;
  }
}

function sequentialRandomInt(digitSequences: readonly number[][]): (max: number) => number {
  let seq = -1;
  let i = 0;
  return () => {
    if (i === 0) seq++;
    const value = digitSequences[seq]![i]!;
    i = (i + 1) % 6;
    return value;
  };
}

describe('OLG-502 submitReportWithReceiptRetry: 基本の送信', () => {
  it('新しい通報は受付番号を発行してcreatedを返す', async () => {
    const store = new InMemoryReportSubmissionStore();
    const result = await submitReportWithReceiptRetry(
      store,
      { idempotencyKey: 'key-1', evidence: evidence('reporter-1') },
      () => 0,
      submittedAt,
    );
    expect(result.state).toBe('created');
    if (result.state !== 'created') throw new Error('expected created');
    expect(isValidReportReceiptIdFormat(result.record.receiptId)).toBe(true);
    expect(store.recordCount).toBe(1);
  });
});

describe('OLG-502 submitReportWithReceiptRetry: 再送(同一idempotencyKey)', () => {
  it('同じ証跡での逐次再送は証跡を増やさず、同じ受付番号をreplayとして返す', async () => {
    const store = new InMemoryReportSubmissionStore();
    const input = { idempotencyKey: 'key-1', evidence: evidence('reporter-1') };
    const first = await submitReportWithReceiptRetry(store, input, () => 1, submittedAt);
    if (first.state !== 'created') throw new Error('expected created');

    const resend = await submitReportWithReceiptRetry(store, input, () => 2, submittedAt);
    expect(resend.state).toBe('replay');
    if (resend.state !== 'replay') throw new Error('expected replay');
    expect(resend.record.receiptId).toBe(first.record.receiptId);
    expect(store.recordCount).toBe(1); // 証跡は1件のまま増えない
  });

  it('同じidempotencyKeyでも証跡が違う再送はkey_conflictとして拒否する(改変・使い回し対策)', async () => {
    const store = new InMemoryReportSubmissionStore();
    const first = await submitReportWithReceiptRetry(
      store,
      { idempotencyKey: 'key-1', evidence: evidence('reporter-1') },
      () => 1,
      submittedAt,
    );
    expect(first.state).toBe('created');

    const tampered = await submitReportWithReceiptRetry(
      store,
      { idempotencyKey: 'key-1', evidence: evidence('reporter-1', 'different-target-message') },
      () => 2,
      submittedAt,
    );
    expect(tampered.state).toBe('key_conflict');
    expect(store.recordCount).toBe(1); // 拒否された分は書き込まれない
  });

  it('真の同時再送(Promise.all)でも証跡は1件だけになり、同じ受付番号へ収束する', async () => {
    const store = new InMemoryReportSubmissionStore();
    const input = { idempotencyKey: 'key-1', evidence: evidence('reporter-1') };

    const [first, concurrentReplay] = await Promise.all([
      submitReportWithReceiptRetry(store, input, () => 1, submittedAt),
      submitReportWithReceiptRetry(store, input, () => 2, submittedAt),
    ]);

    expect(first.state === 'created' || first.state === 'replay').toBe(true);
    expect(concurrentReplay.state === 'created' || concurrentReplay.state === 'replay').toBe(true);
    if (first.state === 'created' || first.state === 'replay') {
      if (concurrentReplay.state === 'created' || concurrentReplay.state === 'replay') {
        expect(first.record.receiptId).toBe(concurrentReplay.record.receiptId);
      }
    }
    // 片方だけがcreated、もう片方はreplay(insertは1回しか成功しない)
    const states = [first.state, concurrentReplay.state].sort();
    expect(states).toEqual(['created', 'replay']);
    expect(store.recordCount).toBe(1);
  });
});

describe('OLG-502 submitReportWithReceiptRetry: 同時通報(別々の通報)', () => {
  it('idempotencyKeyが違う同時通報はそれぞれ別の受付番号を持ち、証跡も別々に残る', async () => {
    const store = new InMemoryReportSubmissionStore();
    const results = await Promise.all([
      submitReportWithReceiptRetry(
        store,
        { idempotencyKey: 'reporter-a-report', evidence: evidence('reporter-a') },
        () => 1,
        submittedAt,
      ),
      submitReportWithReceiptRetry(
        store,
        { idempotencyKey: 'reporter-b-report', evidence: evidence('reporter-b') },
        () => 2,
        submittedAt,
      ),
      submitReportWithReceiptRetry(
        store,
        { idempotencyKey: 'reporter-c-report', evidence: evidence('reporter-c') },
        () => 3,
        submittedAt,
      ),
    ]);
    expect(results.every((r) => r.state === 'created')).toBe(true);
    const receiptIds = results.map((r) => (r.state === 'created' ? r.record.receiptId : null));
    expect(new Set(receiptIds).size).toBe(3); // 全て別の受付番号
    expect(store.recordCount).toBe(3); // 証跡が失われたり混ざったりしない
  });

  it('受付番号だけが無関係の通報同士で衝突しても、新しい受付番号を作り直して両方成功させる', async () => {
    // 1件目・2件目とも最初の候補は同じ乱数列(=同じRPT-...-000000)にして、受付番号だけを衝突させる。
    const store: ReportSubmissionStore & { recordCount: number } = (() => {
      const byKey = new Map<string, ReportRecord>();
      const usedReceiptIds = new Set<string>();
      return {
        async findByIdempotencyKey(key) {
          return byKey.get(key) ?? null;
        },
        async insert(record) {
          if (byKey.has(record.idempotencyKey)) return 'idempotency_conflict';
          if (usedReceiptIds.has(record.receiptId)) return 'receipt_conflict';
          byKey.set(record.idempotencyKey, record);
          usedReceiptIds.add(record.receiptId);
          return 'inserted';
        },
        get recordCount() {
          return byKey.size;
        },
      };
    })();

    const randomInt1 = sequentialRandomInt([[0, 0, 0, 0, 0, 0]]);
    // 1件目が000000を使い切った後にこの2件目が動くので、1回目の候補(000000)は必ず衝突し、
    // 2回目の候補(111111)で成功する。
    const randomInt2 = sequentialRandomInt([
      [0, 0, 0, 0, 0, 0],
      [1, 1, 1, 1, 1, 1],
    ]);

    const first = await submitReportWithReceiptRetry(
      store,
      { idempotencyKey: 'key-1', evidence: evidence('reporter-1') },
      randomInt1,
      submittedAt,
    );
    const second = await submitReportWithReceiptRetry(
      store,
      { idempotencyKey: 'key-2', evidence: evidence('reporter-2') },
      randomInt2,
      submittedAt,
    );
    expect(first.state).toBe('created');
    expect(second.state).toBe('created');
    if (first.state === 'created' && second.state === 'created') {
      expect(first.record.receiptId).toBe('RPT-20260812-000000');
      // 2件目は1件目とぶつかったので、次の乱数列で作り直した番号になる
      expect(second.record.receiptId).toBe('RPT-20260812-111111');
      expect(first.record.receiptId).not.toBe(second.record.receiptId);
    }
    expect(store.recordCount).toBe(2);
  });
});

describe('OLG-502 submitReportWithReceiptRetry: 受付番号の枯渇', () => {
  it('受付番号が上限回数まで衝突し続けたらreceipt_exhaustedを返す', async () => {
    const store: ReportSubmissionStore = {
      async findByIdempotencyKey() {
        return null;
      },
      async insert() {
        return 'receipt_conflict';
      },
    };
    const result = await submitReportWithReceiptRetry(
      store,
      { idempotencyKey: 'key-1', evidence: evidence('reporter-1') },
      () => 0,
      submittedAt,
    );
    expect(result.state).toBe('receipt_exhausted');
  });
});
