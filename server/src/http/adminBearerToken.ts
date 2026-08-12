/**
 * 運用者専用エンドポイントの固定bearer token認証。
 * `serviceStatusAccessController.ts`(OLG-407)が最初に採った「管理画面/認証基盤を新たに作らない
 * 縮小範囲の判断」を、`supportAdminAccessController.ts`(OLG-406残り)でもそのまま再利用するために
 * 共通化した(元は2箇所に同じ実装が重複していた)。token未設定の環境では常に拒否する(fail closed)。
 */

/** 定数時間比較（早期returnによる長さ・内容のtiming leakを避ける）。真の暗号鍵ではないため
 * Node固有APIには依存せず、固定長で両辺を舐める素朴な実装で十分とする。 */
function timingSafeEqualUtf8(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  const length = Math.max(left.length, right.length, 32);
  let diff = left.length ^ right.length;
  for (let index = 0; index < length; index += 1) {
    diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return diff === 0;
}

export type AdminTokenCheck = 'ok' | 'unavailable' | 'invalid';

/** `configured`(bindings由来のsecret)と`Authorization: Bearer <token>`ヘッダを突き合わせる。 */
export function checkAdminBearerToken(request: Request, configured: unknown): AdminTokenCheck {
  if (typeof configured !== 'string' || configured.length === 0) return 'unavailable';
  const header = request.headers.get('Authorization') ?? '';
  const match = /^Bearer (.+)$/.exec(header);
  if (!match || !timingSafeEqualUtf8(match[1], configured)) return 'invalid';
  return 'ok';
}
