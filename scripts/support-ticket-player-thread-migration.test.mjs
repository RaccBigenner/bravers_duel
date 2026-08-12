import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MIGRATION_NAME = '20260812150000_support_ticket_player_thread.sql';
const MIGRATION_PATH = join(ROOT, 'server', 'migrations', MIGRATION_NAME);

async function sql() {
  return (await readFile(MIGRATION_PATH, 'utf8')).replace(/\s+/g, ' ').trim().toLowerCase();
}

function functionBody(value, signature) {
  const start = value.indexOf(signature);
  const end = value.indexOf('$$;', start);
  assert.ok(start >= 0 && end > start, `${signature} not found`);
  return value.slice(start, end);
}

describe('OLG-406 残り: player側返信スレッド閲覧の入口(get_support_ticket_by_receipt) migration', () => {
  it('Supabaseとserverが同じmigrationを参照する', async () => {
    assert.equal(
      await realpath(join(ROOT, 'supabase', 'migrations', MIGRATION_NAME)),
      await realpath(MIGRATION_PATH),
    );
  });

  it('Data APIの全roleから直接実行権限を外し、限定RPCだけをservice_roleへ許可する', async () => {
    const value = await sql();
    assert.match(
      value,
      /revoke all on function public\.get_support_ticket_by_receipt\(uuid, text\)\s+from public, anon, authenticated, service_role/,
    );
    assert.match(
      value,
      /grant execute on function public\.get_support_ticket_by_receipt\(uuid, text\) to service_role/,
    );
  });

  it('accountId/receiptIdの片方でも欠けているかreceipt形式が不正なら例外を投げる', async () => {
    const value = await sql();
    const body = functionBody(value, 'create or replace function public.get_support_ticket_by_receipt(');
    assert.match(
      body,
      /if p_account_id is null or p_receipt_id is null or p_receipt_id !~ '\^sup-\[0-9\]\{8\}-\[0-9\]\{6\}\$' then/,
    );
    assert.match(body, /raise exception using errcode = '22023'/);
  });

  it('account_id一致とqueue=supportの両方を満たすticketだけを引く(他人のticketはnot_found)', async () => {
    const value = await sql();
    const body = functionBody(value, 'create or replace function public.get_support_ticket_by_receipt(');
    assert.match(
      body,
      /where receipt_id = p_receipt_id and account_id = p_account_id and queue = 'support'/,
    );
    assert.match(body, /if v_ticket_id is null then/);
    assert.match(body, /return jsonb_build_object\('state', 'not_found'\)/);
    assert.match(body, /return jsonb_build_object\('state', 'found', 'ticket_id', v_ticket_id\)/);
  });
});
