import { describe, expect, it } from 'vitest';
import { deterministicCardInstanceId } from '../src/ledger/deterministicCardInstanceId';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('deterministicCardInstanceId', () => {
  it('同じpartsからは常に同じUUIDを返す', async () => {
    const a = await deterministicCardInstanceId('account-1', 'STARTER_SLASH', '1', '1-A001-LSR', '0');
    const b = await deterministicCardInstanceId('account-1', 'STARTER_SLASH', '1', '1-A001-LSR', '0');
    expect(a).toBe(b);
    expect(a).toMatch(UUID_PATTERN);
  });

  it('partsが1つでも違えば別のUUIDになる', async () => {
    const base = await deterministicCardInstanceId('account-1', 'STARTER_SLASH', '1', '1-A001-LSR', '0');
    const differentAccount = await deterministicCardInstanceId('account-2', 'STARTER_SLASH', '1', '1-A001-LSR', '0');
    const differentOccurrence = await deterministicCardInstanceId('account-1', 'STARTER_SLASH', '1', '1-A001-LSR', '1');
    expect(differentAccount).not.toBe(base);
    expect(differentOccurrence).not.toBe(base);
  });

  it('version/variantニブルをRFC 4122互換の位置に固定する', async () => {
    const id = await deterministicCardInstanceId('account-1', 'STARTER_SLASH', '1', '1-A001-LSR', '0');
    const [, , third, fourth] = id.split('-');
    expect(third[0]).toBe('5');
    expect(['8', '9', 'a', 'b']).toContain(fourth[0]);
  });
});
