import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MIGRATION_NAME = '20260812110000_npc_stock_seed_archive.sql';
const MIGRATION_PATH = join(ROOT, 'server', 'migrations', MIGRATION_NAME);
const DB_TEST_PATH = join(ROOT, 'server', 'test', 'db', 'npc_stock_seed_archive.test.sql');

async function normalizedMigration() {
  return (await readFile(MIGRATION_PATH, 'utf8')).replace(/\s+/g, ' ').trim().toLowerCase();
}

describe('OLG-209残り NPC在庫SYSTEM_SEED/SELLABLE⇔ARCHIVE配線', () => {
  it('Supabase CLIとserverが同じmigration正本を見る', async () => {
    assert.equal(
      await realpath(join(ROOT, 'supabase', 'migrations', MIGRATION_NAME)),
      await realpath(MIGRATION_PATH),
    );
  });

  it('admin_audit_logはData APIから直接read/writeできない(select onlyで書込みはRPC経由のみ)', async () => {
    const sql = await normalizedMigration();
    assert.match(sql, /alter table public\.admin_audit_log enable row level security/);
    assert.match(
      sql,
      /revoke all on table public\.admin_audit_log from public, anon, authenticated, service_role/,
    );
    assert.match(sql, /grant select on table public\.admin_audit_log to service_role/);
    assert.doesNotMatch(sql, /create policy/);
    assert.doesNotMatch(sql, /grant [^;]* to (?:anon|authenticated)/);
  });

  it('admin_audit_logはreference_type+reference_idで一意(同じ再送は新しい行を作らない)', async () => {
    const sql = await normalizedMigration();
    assert.match(sql, /constraint admin_audit_log_reference_unique unique \(reference_type, reference_id\)/);
    assert.match(sql, /'state', 'replay'/);
    assert.match(sql, /admin_audit_log_conflict/);
  });

  it('record_admin_audit_logは未検証入力を拒否しrecorded/replayのみを返す', async () => {
    const sql = await normalizedMigration();
    const start = sql.indexOf('create or replace function public.record_admin_audit_log(');
    const end = sql.indexOf('$$;', start);
    assert.ok(start >= 0 && end > start);
    const body = sql.slice(start, end);
    assert.match(body, /security definer/);
    assert.match(body, /set search_path = ''/);
    assert.match(body, /admin_audit_log_input_invalid/);
    assert.match(body, /'state', 'recorded'/);
    assert.match(
      sql,
      /grant execute on function public\.record_admin_audit_log\(\s*text, text, text, text, text, jsonb\s*\) to service_role/,
    );
  });

  it('card_instance.stateはSYSTEM_STOCKをリネームせずSYSTEM_STOCK_ARCHIVEを追加するだけ(既存の在庫購入クエリを壊さない)', async () => {
    const sql = await normalizedMigration();
    assert.match(sql, /state in \(\s*'available', 'trade_escrow', 'match_locked', 'system_stock', 'system_stock_archive', 'frozen', 'revoked'\s*\)/);
    assert.match(
      sql,
      /current_owner_type = 'system_shop'\s*and state in \('system_stock', 'system_stock_archive', 'frozen', 'revoked'\)/,
    );
  });

  it('issue_card_instance/transfer_card_instanceはSYSTEM_SHOP行き先にSYSTEM_STOCK_ARCHIVEを許すようcreate or replaceされている(シグネチャ不変)', async () => {
    const sql = await normalizedMigration();
    assert.match(
      sql,
      /grant execute on function public\.issue_card_instance\(\s*uuid, text, text, uuid, text, text, text, text, text, text, text, text\s*\) to service_role/,
    );
    assert.match(
      sql,
      /grant execute on function public\.transfer_card_instance\(\s*uuid, text, uuid, text, text, uuid, text, text, text, text, text\s*\) to service_role/,
    );
    const issueStart = sql.indexOf('create or replace function public.issue_card_instance(');
    const issueEnd = sql.indexOf('$$;', issueStart);
    const issueBody = sql.slice(issueStart, issueEnd);
    assert.match(
      issueBody,
      /p_owner_type = 'system_shop'\s*and p_state not in \('system_stock', 'system_stock_archive', 'frozen', 'revoked'\)/,
    );

    const transferStart = sql.indexOf('create or replace function public.transfer_card_instance(');
    const transferEnd = sql.indexOf('$$;', transferStart);
    const transferBody = sql.slice(transferStart, transferEnd);
    assert.match(
      transferBody,
      /p_to_owner_type = 'system_shop'\s*and p_to_state not in \('system_stock', 'system_stock_archive', 'frozen', 'revoked'\)/,
    );
  });

  it('実stack受入で構造/権限/idempotencyを検査するpgTAPファイルが揃っている', async () => {
    const sql = (await readFile(DB_TEST_PATH, 'utf8')).replace(/\s+/g, ' ').toLowerCase();
    assert.match(sql, /select plan\(/);
    assert.match(sql, /policies_are/);
    assert.match(sql, /system_stock_archive/);
    assert.match(sql, /record_admin_audit_log/);
  });
});
