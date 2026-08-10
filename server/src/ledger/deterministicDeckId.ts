/**
 * OLG-207: デッキ保存のように「同じIdempotency-Keyからは常に同じdeck_idを導きたい」場面向けの
 * 決定的UUID生成。create_saved_deck(server/migrations/20260811120000)はdeck_idの再送を
 * 内容一致replayとして扱うため、ここで同じpartsから毎回同じUUIDを作れれば、保存処理の途中で
 * 落ちて再実行しても同じデッキに収束し、二重作成にならない(crypto.randomUUID()は使わない)。
 *
 * deterministicCardInstanceId.tsと同じ導出方式だが、preimageの名前空間を分けて
 * card_instanceのUUID空間とは衝突しないようにする。
 */
const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'));

export async function deterministicDeckId(...parts: string[]): Promise<string> {
  const preimage = ['bravers-saved-deck-id-v1', ...parts].join('\x1f');
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(preimage)),
  ).slice(0, 16);
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = Array.from(digest, (byte) => HEX[byte]).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
