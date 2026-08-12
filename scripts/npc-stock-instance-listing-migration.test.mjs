import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MIGRATION_NAME = '20260812130000_npc_stock_instance_listing.sql';
const MIGRATION_PATH = join(ROOT, 'server', 'migrations', MIGRATION_NAME);
const DB_TEST_PATH = join(ROOT, 'server', 'test', 'db', 'npc_stock_instance_listing.test.sql');

async function normalizedMigration() {
  return (await readFile(MIGRATION_PATH, 'utf8')).replace(/\s+/g, ' ').trim().toLowerCase();
}

describe('OLG-209残り list_npc_stock_instances(cronの読み取り専用RPC)', () => {
  it('Supabase CLIとserverが同じmigration正本を見る', async () => {
    assert.equal(
      await realpath(join(ROOT, 'supabase', 'migrations', MIGRATION_NAME)),
      await realpath(MIGRATION_PATH),
    );
  });

  it('service_role以外はData API経由でcard_instanceの内訳を読めない', async () => {
    const sql = await normalizedMigration();
    assert.match(
      sql,
      /revoke all on function public\.list_npc_stock_instances\(text\) from public, anon, authenticated;/,
    );
    assert.match(
      sql,
      /grant execute on function public\.list_npc_stock_instances\(text\) to service_role;/,
    );
  });

  it('SYSTEM_SHOP所有かつSYSTEM_STOCK/SYSTEM_STOCK_ARCHIVEの個体だけを対象printingIdで絞る', async () => {
    const sql = await normalizedMigration();
    const start = sql.indexOf('create or replace function public.list_npc_stock_instances(');
    const end = sql.indexOf('$$;', start);
    assert.ok(start >= 0 && end > start);
    const body = sql.slice(start, end);
    assert.match(body, /ci\.current_owner_type = 'system_shop'/);
    assert.match(body, /ci\.state in \('system_stock', 'system_stock_archive'\)/);
    assert.match(body, /ci\.printing_id = p_printing_id/);
  });

  it('個体が今のstateに入った時刻は直近のownership_event.created_atから引く(card_instanceに専用列を足さない)', async () => {
    const sql = await normalizedMigration();
    assert.match(sql, /left join lateral \(\s*select created_at\s*from public\.ownership_event/);
    assert.match(sql, /order by event_id desc\s*limit 1/);
    assert.match(sql, /coalesce\(oe\.created_at, ci\.created_at\) as entered_at/);
  });

  it('実stack受入でACL/絞り込みを検査するpgTAPファイルが揃っている', async () => {
    const sql = (await readFile(DB_TEST_PATH, 'utf8')).replace(/\s+/g, ' ').toLowerCase();
    assert.match(sql, /select plan\(/);
    assert.match(sql, /function_privs_are/);
    assert.match(sql, /list_npc_stock_instances/);
  });
});
