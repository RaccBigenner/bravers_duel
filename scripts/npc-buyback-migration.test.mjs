import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MIGRATION_NAME = '20260811160000_npc_buyback.sql';
const MIGRATION_PATH = join(ROOT, 'server', 'migrations', MIGRATION_NAME);
const DB_TEST_PATH = join(ROOT, 'server', 'test', 'db', 'npc_buyback.test.sql');

async function normalizedMigration() {
  return (await readFile(MIGRATION_PATH, 'utf8')).replace(/\s+/g, ' ').trim().toLowerCase();
}

describe('OLG-208 NPC buyback migration', () => {
  it('Supabase CLIとserverが同じmigration正本を見る', async () => {
    assert.equal(
      await realpath(join(ROOT, 'supabase', 'migrations', MIGRATION_NAME)),
      await realpath(MIGRATION_PATH),
    );
  });

  it('guard/order tableはData APIから直接read/writeできない', async () => {
    const sql = await normalizedMigration();
    for (const table of ['npc_buyback_global_guard', 'npc_buyback_account_guard', 'npc_buyback_order']) {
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

  it('日次集計はnpc_buyback_orderの実成立行から再集計する(独立した増分カウンタを持たない)', async () => {
    const sql = await normalizedMigration();
    assert.match(sql, /select coalesce\(sum\(price_bp\), 0\) into v_account_total_bp/);
    assert.match(sql, /select count\(\*\) into v_oracle_count/);
    assert.match(sql, /select coalesce\(sum\(price_bp\), 0\) into v_global_total_bp/);
    assert.doesNotMatch(sql, /create table public\.npc_buyback_account_daily/);
  });

  it('営業日はJST 04:00境界(statement_timestampをJSTへ変換し4時間引いてdate化)で決まる', async () => {
    const sql = await normalizedMigration();
    assert.match(
      sql,
      /v_business_day := \(\(statement_timestamp\(\) at time zone 'asia\/tokyo'\) - interval '4 hours'\)::date/,
    );
  });

  it('lockは全体guard→accountguard→card_instance行の順で固定されている(deadlock回避)', async () => {
    const sql = await normalizedMigration();
    const start = sql.indexOf('create or replace function public.sell_card_instance_to_npc(');
    const end = sql.indexOf('$$;', start);
    assert.ok(start >= 0 && end > start);
    const body = sql.slice(start, end);
    const globalGuardIdx = body.indexOf('from public.npc_buyback_global_guard for update');
    const accountGuardIdx = body.indexOf('where account_id = p_account_id for update');
    const instanceLockIdx = body.indexOf('for update', body.indexOf('from public.card_instance'));
    assert.ok(globalGuardIdx >= 0 && accountGuardIdx > globalGuardIdx && instanceLockIdx > accountGuardIdx);
  });

  it('売却可能な在庫はAVAILABLE・非STARTER_FREEに限定する', async () => {
    const sql = await normalizedMigration();
    assert.match(sql, /and state = 'available'/);
    assert.match(sql, /and obtained_via <> 'starter_free'/);
  });

  it('sell_card_instance_to_npcは未検証入力を拒否し、成立/replay/各上限超過/在庫無しを区別する', async () => {
    const sql = await normalizedMigration();
    const start = sql.indexOf('create or replace function public.sell_card_instance_to_npc(');
    const end = sql.lastIndexOf('$$;');
    assert.ok(start >= 0 && end > start);
    const definition = sql.slice(start, end);
    assert.match(definition, /security definer/);
    assert.match(definition, /set search_path = ''/);
    assert.match(definition, /npc_buyback_input_invalid/);
    assert.match(definition, /npc_buyback_order_conflict/);
    assert.match(definition, /'state', 'replay'/);
    assert.match(definition, /'state', 'settled'/);
    assert.match(definition, /'state', 'no_sellable_instance'/);
    assert.match(definition, /'state', 'account_daily_cap_exceeded'/);
    assert.match(definition, /'state', 'account_oracle_cap_exceeded'/);
    assert.match(definition, /'state', 'global_daily_cap_exceeded'/);
    assert.match(
      sql,
      /grant execute on function public\.sell_card_instance_to_npc\(\s*uuid, text, text, integer, text, text, integer, integer, integer\s*\) to service_role/,
    );
  });

  it('実stack受入で構造/権限/原子性を検査するpgTAPファイルが揃っている', async () => {
    const sql = (await readFile(DB_TEST_PATH, 'utf8')).replace(/\s+/g, ' ').toLowerCase();
    assert.match(sql, /select plan\(/);
    assert.match(sql, /policies_are/);
    assert.match(sql, /account_daily_cap_exceeded/);
    assert.match(sql, /account_oracle_cap_exceeded/);
    assert.match(sql, /global_daily_cap_exceeded/);
  });
});
