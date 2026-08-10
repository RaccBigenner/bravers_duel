import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MIGRATION_NAME = '20260811090000_booster_pack_order.sql';
const MIGRATION_PATH = join(ROOT, 'server', 'migrations', MIGRATION_NAME);
const DB_TEST_PATH = join(ROOT, 'server', 'test', 'db', 'booster_pack_order.test.sql');

async function normalizedMigration() {
  return (await readFile(MIGRATION_PATH, 'utf8')).replace(/\s+/g, ' ').trim().toLowerCase();
}

describe('OLG-204 booster pack order migration', () => {
  it('Supabase CLIとserverが同じmigration正本を見る', async () => {
    assert.equal(
      await realpath(join(ROOT, 'supabase', 'migrations', MIGRATION_NAME)),
      await realpath(MIGRATION_PATH),
    );
  });

  it('pack_pity_counter/pack_orderはData APIから直接read/writeできない', async () => {
    const sql = await normalizedMigration();
    for (const table of ['pack_pity_counter', 'pack_order']) {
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

  it('pack_pity_counterはfinalize_pack_orderだけが更新する(直接update/deleteをmigrationへ持ち込まない)', async () => {
    const sql = await normalizedMigration();
    const outsideFinalize = sql
      .split('create or replace function public.finalize_pack_order')[0];
    assert.doesNotMatch(outsideFinalize, /update public\.pack_pity_counter/);
    assert.doesNotMatch(sql, /delete from public\.pack_pity_counter/);
    assert.doesNotMatch(sql, /delete from public\.pack_order/);
  });

  it('drawn_printing_idsはprintingId形式のみを許し、reserved/drawnの整合をDB制約で縛る', async () => {
    const sql = await normalizedMigration();
    assert.match(sql, /pack_order_drawn_consistency/);
    assert.match(sql, /pack_order_drawn_printing_ids_format/);
    assert.match(sql, /array_length\(drawn_printing_ids, 1\) = 5/);
  });

  it('reserve_pack_orderは未検証入力を拒否し、drawn前はactive_replay・drawn後はreplayを返す', async () => {
    const sql = await normalizedMigration();
    const start = sql.indexOf('create or replace function public.reserve_pack_order(');
    const end = sql.indexOf('$$;', start);
    assert.ok(start >= 0 && end > start);
    const definition = sql.slice(start, end);
    assert.match(definition, /security definer/);
    assert.match(definition, /set search_path = ''/);
    assert.match(definition, /pack_order_input_invalid/);
    assert.match(definition, /'state', 'reserved'/);
    assert.match(definition, /'state', 'active_replay'/);
    assert.match(definition, /'state', 'replay'/);
    assert.match(definition, /exception when unique_violation/);
    assert.match(
      sql,
      /grant execute on function public\.reserve_pack_order\(\s*uuid, text, text, text, integer, integer\s*\) to service_role/,
    );
  });

  it('finalize_pack_orderは天井counterをcompare-and-setし、食い違えばstale_pity_stateを返す', async () => {
    const sql = await normalizedMigration();
    const start = sql.indexOf('create or replace function public.finalize_pack_order(');
    const end = sql.lastIndexOf('$$;');
    assert.ok(start >= 0 && end > start);
    const definition = sql.slice(start, end);
    assert.match(definition, /security definer/);
    assert.match(definition, /set search_path = ''/);
    assert.match(definition, /pack_order_input_invalid/);
    assert.match(definition, /pack_order_not_found/);
    assert.match(definition, /where account_id = p_account_id and counter = v_order\.pity_counter_before/);
    assert.match(definition, /'state', 'stale_pity_state'/);
    assert.match(definition, /'state', 'finalized'/);
    assert.match(definition, /'state', 'replay'/);
    assert.match(
      sql,
      /grant execute on function public\.finalize_pack_order\(\s*uuid, text, text\[\], integer\s*\) to service_role/,
    );
  });

  it('実stack受入で構造/権限/原子性を検査するpgTAPファイルが揃っている', async () => {
    const sql = (await readFile(DB_TEST_PATH, 'utf8')).replace(/\s+/g, ' ').toLowerCase();
    assert.match(sql, /select plan\(/);
    assert.match(sql, /policies_are/);
    assert.match(sql, /stale_pity_state/);
  });
});
