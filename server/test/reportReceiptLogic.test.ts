import { describe, expect, it } from 'vitest';
import { isValidReportReceiptIdFormat } from '@bravers/protocol';
import {
  MAX_REPORT_RECEIPT_ID_ATTEMPTS,
  REPORT_RECEIPT_DIGIT_COUNT,
  generateReportReceiptId,
  generateUniqueReportReceiptId,
} from '../src/moderation/reportReceiptLogic';

describe('OLG-502 通報の受付番号ロジック(server専用: 受付番号生成)', () => {
  it('決められた桁数の乱数呼び出しでRPT-YYYYMMDD-######を作る', () => {
    let calls = 0;
    const receiptId = generateReportReceiptId((max) => {
      calls++;
      expect(max).toBe(10);
      return 0;
    }, new Date(Date.UTC(2026, 7, 7)));
    expect(calls).toBe(REPORT_RECEIPT_DIGIT_COUNT);
    expect(receiptId).toBe('RPT-20260807-000000');
    expect(isValidReportReceiptIdFormat(receiptId)).toBe(true);
  });

  it('乱数の戻り値をそのまま桁へ反映する', () => {
    const digits = [1, 2, 3, 4, 5, 6];
    let i = 0;
    const receiptId = generateReportReceiptId(() => digits[i++], new Date(Date.UTC(2026, 0, 1)));
    expect(receiptId).toBe('RPT-20260101-123456');
  });

  it('月・日は2桁ゼロ埋めにする', () => {
    const receiptId = generateReportReceiptId(() => 0, new Date(Date.UTC(2026, 2, 5)));
    expect(receiptId).toBe('RPT-20260305-000000');
  });

  it('問い合わせ(SUP-)の受付番号形式とは混同しない別プレフィックスにする', () => {
    const receiptId = generateReportReceiptId(() => 0, new Date(Date.UTC(2026, 7, 7)));
    expect(receiptId.startsWith('RPT-')).toBe(true);
    expect(receiptId.startsWith('SUP-')).toBe(false);
  });

  it('一意性: 同じ日でも6桁の組み合わせが違えば受付番号は必ず違う(全数探索、衝突0件)', () => {
    // 受付番号のランダム部分は6桁(000000〜999999、100万通り)しかないため、
    // 起こりうる全ての桁列を尽くしても衝突しない(=文字列化がinjectiveである)ことを
    // 統計的サンプリングではなく全数探索で確認する(乱数由来のflakeが起きない証明)。
    const submittedAt = new Date(Date.UTC(2026, 7, 11));
    const seen = new Set<string>();
    const TOTAL = 10 ** REPORT_RECEIPT_DIGIT_COUNT;
    for (let n = 0; n < TOTAL; n++) {
      const digits = String(n).padStart(REPORT_RECEIPT_DIGIT_COUNT, '0');
      let i = 0;
      const receiptId = generateReportReceiptId(() => Number(digits[i++]), submittedAt);
      seen.add(receiptId);
    }
    expect(seen.size).toBe(TOTAL);
  });

  it('一意性: 日付が違えば同じ乱数列でも受付番号は違う', () => {
    const digits = [9, 8, 7, 6, 5, 4];
    const receiptIdDay1 = generateReportReceiptId((...args) => digits[0], new Date(Date.UTC(2026, 7, 11)));
    const idFor = (date: Date) => {
      let i = 0;
      return generateReportReceiptId(() => digits[i++], date);
    };
    expect(idFor(new Date(Date.UTC(2026, 7, 11)))).not.toBe(idFor(new Date(Date.UTC(2026, 7, 12))));
  });
});

describe('OLG-502 generateUniqueReportReceiptId(衝突時の再生成)', () => {
  const submittedAt = new Date(Date.UTC(2026, 7, 11));

  it('衝突が無ければ1回で受付番号を返す', async () => {
    let calls = 0;
    const randomInt = () => {
      calls++;
      return 0;
    };
    const result = await generateUniqueReportReceiptId(randomInt, submittedAt, () => false);
    expect(result).toEqual({ receiptId: 'RPT-20260811-000000', attempts: 1 });
    expect(calls).toBe(REPORT_RECEIPT_DIGIT_COUNT); // 1回分の乱数呼び出しだけ
  });

  it('既に使われている受付番号は再抽選し、空いている番号が見つかったら返す', async () => {
    // 1回目の乱数列は全部0(=RPT-...-000000)で「使用済み」扱い、2回目は全部1にして空きを返す。
    const digitSequences = [
      [0, 0, 0, 0, 0, 0],
      [1, 1, 1, 1, 1, 1],
    ];
    let seqIndex = -1;
    let i = 0;
    const randomInt = () => {
      if (i === 0) seqIndex++;
      const value = digitSequences[seqIndex][i];
      i = (i + 1) % REPORT_RECEIPT_DIGIT_COUNT;
      return value;
    };
    const taken = new Set(['RPT-20260811-000000']);
    const result = await generateUniqueReportReceiptId(randomInt, submittedAt, (candidate) =>
      taken.has(candidate),
    );
    expect(result).toEqual({ receiptId: 'RPT-20260811-111111', attempts: 2 });
  });

  it('上限回数まで衝突し続けたらnullを返す(全部を使用済み扱いにして再送を打ち切る)', async () => {
    let attempts = 0;
    const randomInt = () => 0; // 常に同じRPT-...-000000を作る
    const result = await generateUniqueReportReceiptId(randomInt, submittedAt, () => {
      attempts++;
      return true; // 常に「使用済み」
    });
    expect(result).toBeNull();
    expect(attempts).toBe(MAX_REPORT_RECEIPT_ID_ATTEMPTS);
  });

  it('isReceiptIdTakenが非同期でも動く', async () => {
    const sequences = [
      [0, 0, 0, 0, 0, 0],
      [2, 0, 2, 6, 0, 8],
    ];
    let seq = 0;
    let i = 0;
    const randomInt = () => {
      const value = sequences[seq][i];
      i++;
      if (i === REPORT_RECEIPT_DIGIT_COUNT) {
        i = 0;
        seq++;
      }
      return value;
    };
    const result = await generateUniqueReportReceiptId(
      randomInt,
      submittedAt,
      async (candidate) => {
        await Promise.resolve();
        return candidate === 'RPT-20260811-000000'; // 1回目の候補だけ使用済み扱い
      },
    );
    expect(result?.receiptId).toBe('RPT-20260811-202608');
    expect(result?.attempts).toBe(2);
  });
});
