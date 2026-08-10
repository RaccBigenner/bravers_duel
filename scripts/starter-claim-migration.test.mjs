import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MIGRATION_NAME = '20260808090000_starter_claim.sql';
const MIGRATION_PATH = join(ROOT, 'server', 'migrations', MIGRATION_NAME);
const DB_TEST_PATH = join(ROOT, 'server', 'test', 'db', 'starter_claim.test.sql');

async function normalizedMigration() {
  return (await readFile(MIGRATION_PATH, 'utf8')).replace(/\s+/g, ' ').trim().toLowerCase();
}

describe('OLG-202 starter claim migration', () => {
  it('Supabase CLIとserverが同じmigration正本を見る', async () => {
    assert.equal(
      await realpath(join(ROOT, 'supabase', 'migrations', MIGRATION_NAME)),
      await realpath(MIGRATION_PATH),
    );
  });

  it('starter_claimがData APIから直接read/writeできない', async () => {
    const sql = await normalizedMigration();
    assert.match(sql, /alter table public\.starter_claim enable row level security/);
    assert.match(
      sql,
      /revoke all on table public\.starter_claim from public, anon, authenticated, service_role/,
    );
    assert.match(sql, /grant select on table public\.starter_claim to service_role/);
    assert.doesNotMatch(sql, /create policy/);
    assert.doesNotMatch(sql, /grant [^;]* to (?:anon|authenticated)/);
    assert.doesNotMatch(
      sql,
      /grant (?:insert|update|delete)[^;]* on table[^;]* to service_role/,
    );
  });

  it('starter_claimはaccount_idを主キーにし、1アカウント1行しか持てない', async () => {
    const sql = await normalizedMigration();
    assert.match(sql, /account_id uuid primary key references public\.account \(account_id\)/);
    assert.doesNotMatch(sql, /update public\.starter_claim/);
    assert.doesNotMatch(sql, /delete from public\.starter_claim/);
  });

  it('claim_free_starterは未検証入力を拒否し、同一内容の再送だけreplayを返す', async () => {
    const sql = await normalizedMigration();
    const start = sql.indexOf('create or replace function public.claim_free_starter(');
    const end = sql.indexOf('$$;', start);
    assert.ok(start >= 0 && end > start);
    const definition = sql.slice(start, end);
    assert.match(definition, /security definer/);
    assert.match(definition, /set search_path = ''/);
    assert.match(definition, /starter_claim_input_invalid/);
    assert.match(definition, /'state', 'claimed'/);
    assert.match(definition, /'state', 'replay'/);
    assert.match(definition, /'state', 'already_claimed'/);
    assert.match(definition, /exception when unique_violation/);
    assert.match(
      sql,
      /grant execute on function public\.claim_free_starter\(\s*uuid, text, integer, text\s*\) to service_role/,
    );
  });

  it('実stack受入で構造/権限/原子性を検査するpgTAPファイルが揃っている', async () => {
    const sql = (await readFile(DB_TEST_PATH, 'utf8')).replace(/\s+/g, ' ').toLowerCase();
    assert.match(sql, /select plan\(/);
    assert.match(sql, /table_privs_are/);
  });
});
