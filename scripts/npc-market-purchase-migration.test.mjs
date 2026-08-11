import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MIGRATION_NAME = '20260811170000_npc_market_purchase.sql';
const MIGRATION_PATH = join(ROOT, 'server', 'migrations', MIGRATION_NAME);
const DB_TEST_PATH = join(ROOT, 'server', 'test', 'db', 'npc_market_purchase.test.sql');

async function normalizedMigration() {
  return (await readFile(MIGRATION_PATH, 'utf8')).replace(/\s+/g, ' ').trim().toLowerCase();
}

describe('OLG-209/210 NPC market purchase migration', () => {
  it('Supabase CLIとserverが同じmigration正本を見る', async () => {
    assert.equal(
      await realpath(join(ROOT, 'supabase', 'migrations', MIGRATION_NAME)),
      await realpath(MIGRATION_PATH),
    );
  });

  it('guard/order tableはData APIから直接read/writeできない', async () => {
    const sql = await normalizedMigration();
    for (const table of ['npc_market_account_oracle_guard', 'npc_market_order']) {
      assert.match(sql, new RegExp(`alter table public\\.${table} enable row level security`));
      assert.match(
        sql,
        new RegExp(`revoke all on table public\\.${table} from public, anon, authenticated, service_role`),
      );
      assert.match(sql, new RegExp(`grant select on table public\\.${table} to service_role`));
    }
    assert.doesNotMatch(sql, /create policy/);
    assert.doesNotMatch(sql, /grant [^;]* to (?:anon|authenticated)/);
  });

  it('7日窓の購入上限はnpc_market_orderの実成立行から再集計する(独立した増分カウンタを持たない)', async () => {
    const sql = await normalizedMigration();
    assert.match(sql, /select count\(\*\) into v_recent_count/);
    assert.match(sql, /and created_at >= v_window_start/);
    assert.doesNotMatch(sql, /create table public\.npc_market_account_oracle_counter/);
  });

  it('lockはaccount×oracle guard→card_instance行→bp_wallet行の順で固定されている(deadlock回避)', async () => {
    const sql = await normalizedMigration();
    const start = sql.indexOf('create or replace function public.buy_card_instance_from_npc(');
    const end = sql.indexOf('$$;', start);
    assert.ok(start >= 0 && end > start);
    const body = sql.slice(start, end);
    const guardIdx = body.indexOf(
      'where account_id = p_account_id and oracle_id = p_oracle_id for update',
    );
    const instanceLockIdx = body.indexOf('for update', body.indexOf('from public.card_instance'));
    const walletLockIdx = body.indexOf('from public.bp_wallet where account_id = p_account_id for update');
    assert.ok(guardIdx >= 0 && instanceLockIdx > guardIdx && walletLockIdx > instanceLockIdx);
  });

  it('購入在庫はSYSTEM_SHOP名義・SYSTEM_STOCKの個体に限定する', async () => {
    const sql = await normalizedMigration();
    assert.match(sql, /current_owner_type = 'system_shop'/);
    assert.match(sql, /and state = 'system_stock'/);
  });

  it('buy_card_instance_from_npcは未検証入力を拒否し、成立/replay/上限超過/在庫無し/残高不足を区別する', async () => {
    const sql = await normalizedMigration();
    const start = sql.indexOf('create or replace function public.buy_card_instance_from_npc(');
    const end = sql.lastIndexOf('$$;');
    assert.ok(start >= 0 && end > start);
    const definition = sql.slice(start, end);
    assert.match(definition, /security definer/);
    assert.match(definition, /set search_path = ''/);
    assert.match(definition, /npc_market_purchase_input_invalid/);
    assert.match(definition, /npc_market_order_conflict/);
    assert.match(definition, /'state', 'replay'/);
    assert.match(definition, /'state', 'settled'/);
    assert.match(definition, /'state', 'no_stock'/);
    assert.match(definition, /'state', 'account_oracle_purchase_cap_exceeded'/);
    assert.match(definition, /'state', 'insufficient_balance'/);
    assert.match(
      sql,
      /grant execute on function public\.buy_card_instance_from_npc\(\s*uuid, text, text, integer, text, text, integer, integer\s*\) to service_role/,
    );
  });

  it('実stack受入で構造/権限/原子性を検査するpgTAPファイルが揃っている', async () => {
    const sql = (await readFile(DB_TEST_PATH, 'utf8')).replace(/\s+/g, ' ').toLowerCase();
    assert.match(sql, /select plan\(/);
    assert.match(sql, /policies_are/);
    assert.match(sql, /account_oracle_purchase_cap_exceeded/);
    assert.match(sql, /no_stock/);
    assert.match(sql, /insufficient_balance/);
  });
});
