/**
 * OLG-202: starter/booster発行のように「同じ入力からは常に同じinstance_idを導きたい」場面向けの
 * 決定的UUID生成。issue_card_instance(server/migrations/20260807140000)はinstance_idの再送を
 * 内容一致replayとして扱うため、ここで同じpartsから毎回同じUUIDを作れれば、発行処理の途中で
 * 落ちて再実行しても同じ個体に収束し、二重発行にならない（crypto.randomUUID()は使わない）。
 *
 * RFC 4122 v5(名前空間+SHA-256)風にversion/variantニブルだけ合わせた導出で、
 * server/src/ledger/ownershipBpLedgerStore.tsのUUID_PATTERN(version 1-5, variant 8-b)を満たす。
 */
const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'));

export async function deterministicCardInstanceId(...parts: string[]): Promise<string> {
  const preimage = ['bravers-card-instance-id-v1', ...parts].join('\x1f');
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(preimage)),
  ).slice(0, 16);
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = Array.from(digest, (byte) => HEX[byte]).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
