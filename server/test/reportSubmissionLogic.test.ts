import { describe, expect, it } from 'vitest';
import { isValidReportReceiptIdFormat, parseReportSubmissionResponse } from '@bravers/protocol';
import { buildReportEvidenceSnapshot } from '../src/moderation/reportEvidenceSnapshot';
import {
  InMemoryReportSubmissionStore,
  buildReportSubmissionResponse,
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

describe('OLG-502 InMemoryReportSubmissionStore: 受付番号と証跡をまとめて保存する', () => {
  it('保存直後に受付番号(idempotencyKeyを知らない側)からも同じ証跡を引ける', async () => {
    const store = new InMemoryReportSubmissionStore();
    const submittedEvidence = evidence('reporter-1');
    const result = await submitReportWithReceiptRetry(
      store,
      { idempotencyKey: 'key-1', evidence: submittedEvidence },
      () => 0,
      submittedAt,
    );
    if (result.state !== 'created') throw new Error('expected created');

    // idempotencyKeyを起点にした読み取り(通報者の再送用)
    const byKey = await store.findByIdempotencyKey('key-1');
    expect(byKey?.receiptId).toBe(result.record.receiptId);
    expect(byKey?.evidence).toEqual(submittedEvidence);

    // 受付番号を起点にした読み取り(調査画面用、idempotencyKeyを知らなくても引ける)
    const byReceiptId = store.findByReceiptId(result.record.receiptId);
    expect(byReceiptId?.idempotencyKey).toBe('key-1');
    expect(byReceiptId?.evidence).toEqual(submittedEvidence);
  });

  it('存在しない受付番号・idempotencyKeyはどちらもnullを返す(でっち上げ番号で証跡を引けない)', async () => {
    const store = new InMemoryReportSubmissionStore();
    await submitReportWithReceiptRetry(
      store,
      { idempotencyKey: 'key-1', evidence: evidence('reporter-1') },
      () => 0,
      submittedAt,
    );
    expect(store.findByReceiptId('RPT-20260812-999999')).toBeNull();
    expect(await store.findByIdempotencyKey('unknown-key')).toBeNull();
  });

  it('別々の通報は受付番号・証跡ともに混ざらず、それぞれ独立に引ける', async () => {
    const store = new InMemoryReportSubmissionStore();
    const evidenceA = evidence('reporter-a');
    const evidenceB = evidence('reporter-b');
    const resultA = await submitReportWithReceiptRetry(
      store,
      { idempotencyKey: 'key-a', evidence: evidenceA },
      () => 1,
      submittedAt,
    );
    const resultB = await submitReportWithReceiptRetry(
      store,
      { idempotencyKey: 'key-b', evidence: evidenceB },
      () => 2,
      submittedAt,
    );
    if (resultA.state !== 'created' || resultB.state !== 'created') {
      throw new Error('expected created');
    }

    expect(store.findByReceiptId(resultA.record.receiptId)?.evidence).toEqual(evidenceA);
    expect(store.findByReceiptId(resultB.record.receiptId)?.evidence).toEqual(evidenceB);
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

describe('OLG-502 buildReportSubmissionResponse: 保存が終わった直後に受付番号を返す', () => {
  it("'created'は保存した受付番号・分類をそのままレスポンスとして返す", async () => {
    const store = new InMemoryReportSubmissionStore();
    const result = await submitReportWithReceiptRetry(
      store,
      { idempotencyKey: 'key-1', evidence: evidence('reporter-1') },
      () => 0,
      submittedAt,
    );
    const response = buildReportSubmissionResponse(result);
    expect(result.state).toBe('created');
    if (result.state !== 'created') throw new Error('expected created');
    expect(response).toEqual({
      type: 'reportSubmission',
      receiptId: result.record.receiptId,
      category: 'abusiveLanguage',
    });
  });

  it("'replay'(同一内容の再送)も同じ受付番号をレスポンスとして返す(証跡は増やさず本人には即座に応答する)", async () => {
    const store = new InMemoryReportSubmissionStore();
    const input = { idempotencyKey: 'key-1', evidence: evidence('reporter-1') };
    const first = await submitReportWithReceiptRetry(store, input, () => 1, submittedAt);
    const resend = await submitReportWithReceiptRetry(store, input, () => 2, submittedAt);

    expect(resend.state).toBe('replay');
    const firstResponse = buildReportSubmissionResponse(first);
    const resendResponse = buildReportSubmissionResponse(resend);
    expect(resendResponse).toEqual(firstResponse);
  });

  it("'key_conflict'は受付番号を持たないためnullを返す(呼び出し側がエラー応答を組み立てる)", async () => {
    const store = new InMemoryReportSubmissionStore();
    await submitReportWithReceiptRetry(
      store,
      { idempotencyKey: 'key-1', evidence: evidence('reporter-1') },
      () => 1,
      submittedAt,
    );
    const tampered = await submitReportWithReceiptRetry(
      store,
      { idempotencyKey: 'key-1', evidence: evidence('reporter-1', 'different-target-message') },
      () => 2,
      submittedAt,
    );
    expect(buildReportSubmissionResponse(tampered)).toBeNull();
  });

  it("'receipt_exhausted'も受付番号を持たないためnullを返す", async () => {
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
    expect(buildReportSubmissionResponse(result)).toBeNull();
  });

  it('生成したレスポンスは@bravers/protocolのparseReportSubmissionResponseで読み取れる形と一致する(型の整合確認)', async () => {
    // buildReportSubmissionResponse自体が内部でparseReportSubmissionResponseを呼んでいるため
    // TypeScriptの型注釈だけでも静的には整合するが、ここでは実際の戻り値を独立にもう一度
    // parseReportSubmissionResponseへ通し、実行時の値としても`@bravers/protocol`側の
    // ReportSubmissionResponseの検査条件(exact keys・receiptId形式・categoryの妥当性)を
    // 満たしていることを確認する。
    const store = new InMemoryReportSubmissionStore();
    const result = await submitReportWithReceiptRetry(
      store,
      { idempotencyKey: 'key-1', evidence: evidence('reporter-1') },
      () => 0,
      submittedAt,
    );
    const response = buildReportSubmissionResponse(result);
    expect(response).not.toBeNull();
    expect(parseReportSubmissionResponse(response)).toEqual(response);
  });
});
