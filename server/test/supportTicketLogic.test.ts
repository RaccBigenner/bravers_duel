import { describe, expect, it } from 'vitest';
import { isValidSupportReceiptIdFormat } from '@bravers/protocol';
import { RECEIPT_DIGIT_COUNT, generateReceiptId } from '../src/support/supportTicketLogic';

describe('OLG-406 support ticket logic (server専用: 受付番号生成)', () => {
  it('決められた桁数の乱数呼び出しでSUP-YYYYMMDD-######を作る', () => {
    let calls = 0;
    const receiptId = generateReceiptId((max) => {
      calls++;
      expect(max).toBe(10);
      return 0;
    }, new Date(Date.UTC(2026, 7, 7)));
    expect(calls).toBe(RECEIPT_DIGIT_COUNT);
    expect(receiptId).toBe('SUP-20260807-000000');
    expect(isValidSupportReceiptIdFormat(receiptId)).toBe(true);
  });

  it('乱数の戻り値をそのまま桁へ反映する', () => {
    const digits = [1, 2, 3, 4, 5, 6];
    let i = 0;
    const receiptId = generateReceiptId(() => digits[i++], new Date(Date.UTC(2026, 0, 1)));
    expect(receiptId).toBe('SUP-20260101-123456');
  });

  it('月・日は2桁ゼロ埋めにする', () => {
    const receiptId = generateReceiptId(() => 0, new Date(Date.UTC(2026, 2, 5)));
    expect(receiptId).toBe('SUP-20260305-000000');
  });
});
