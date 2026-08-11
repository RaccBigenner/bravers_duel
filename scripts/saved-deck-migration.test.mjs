import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MIGRATION_NAME = '20260811120000_saved_deck.sql';
const MIGRATION_PATH = join(ROOT, 'server', 'migrations', MIGRATION_NAME);
const DB_TEST_PATH = join(ROOT, 'server', 'test', 'db', 'saved_deck.test.sql');

async function normalizedMigration() {
  return (await readFile(MIGRATION_PATH, 'utf8')).replace(/\s+/g, ' ').trim().toLowerCase();
}

function functionBody(sql, name) {
  const start = sql.indexOf(`create or replace function public.${name}(`);
  const end = sql.indexOf('$$;', start);
  assert.ok(start >= 0 && end > start, `${name} definition found`);
  return sql.slice(start, end);
}

describe('OLG-207 saved deck migration', () => {
  it('Supabase CLIとserverが同じmigration正本を見る', async () => {
    assert.equal(
      await realpath(join(ROOT, 'supabase', 'migrations', MIGRATION_NAME)),
      await realpath(MIGRATION_PATH),
    );
  });

  it('saved_deckがData APIから直接read/writeできない', async () => {
    const sql = await normalizedMigration();
    assert.match(sql, /alter table public\.saved_deck enable row level security/);
    assert.match(
      sql,
      /revoke all on table public\.saved_deck from public, anon, authenticated, service_role/,
    );
    assert.match(sql, /grant select on table public\.saved_deck to service_role/);
    assert.doesNotMatch(sql, /create policy/);
    assert.doesNotMatch(sql, /grant [^;]* to (?:anon|authenticated)/);
    assert.doesNotMatch(
      sql,
      /grant (?:insert|update|delete)[^;]* on table[^;]* to service_role/,
    );
  });

  it('saved_deckはdeck_idを主キーにし、account_idへのFKを持つ', async () => {
    const sql = await normalizedMigration();
    assert.match(sql, /deck_id uuid primary key/);
    assert.match(sql, /account_id uuid not null references public\.account \(account_id\)/);
  });

  it('list_owned_cardsはAVAILABLEなACCOUNT所持だけを集計するstable security definer関数', async () => {
    const sql = await normalizedMigration();
    const body = functionBody(sql, 'list_owned_cards');
    assert.match(body, /stable/);
    assert.match(body, /security definer/);
    assert.match(body, /set search_path = ''/);
    assert.match(body, /current_owner_type = 'account'/);
    assert.match(body, /state = 'available'/);
    assert.match(
      sql,
      /grant execute on function public\.list_owned_cards\(\s*uuid\s*\) to service_role/,
    );
  });

  it('create_saved_deckは未検証入力を拒否し、同一内容の再送だけreplayを返す', async () => {
    const sql = await normalizedMigration();
    const body = functionBody(sql, 'create_saved_deck');
    assert.match(body, /security definer/);
    assert.match(body, /set search_path = ''/);
    assert.match(body, /saved_deck_input_invalid/);
    assert.match(body, /saved_deck_create_conflict/);
    assert.match(body, /'state', 'created'/);
    assert.match(body, /'state', 'replay'/);
    assert.match(body, /exception when unique_violation/);
    assert.match(
      sql,
      /grant execute on function public\.create_saved_deck\(\s*uuid, uuid, text, text\[\], text\[\], text, integer, text\s*\) to service_role/,
    );
  });

  it('update_saved_deckはcompare-and-setで、他アカウントのデッキはnot_foundにして存在を漏らさない', async () => {
    const sql = await normalizedMigration();
    const body = functionBody(sql, 'update_saved_deck');
    assert.match(body, /security definer/);
    assert.match(body, /where deck_id = p_deck_id and account_id = p_account_id/);
    assert.match(body, /'state', 'not_found'/);
    assert.match(body, /'state', 'version_mismatch'/);
    assert.match(body, /'state', 'replay'/);
    assert.match(body, /'state', 'updated'/);
  });

  it('delete_saved_deckは再送で二重削除エラーにならず、version不一致はfail closedにする', async () => {
    const sql = await normalizedMigration();
    const body = functionBody(sql, 'delete_saved_deck');
    assert.match(body, /security definer/);
    assert.match(body, /'state', 'replay'/);
    assert.match(body, /'state', 'version_mismatch'/);
    assert.match(body, /'state', 'deleted'/);
  });

  it('実stack受入で構造/権限/原子性を検査するpgTAPファイルが揃っている', async () => {
    const sql = (await readFile(DB_TEST_PATH, 'utf8')).replace(/\s+/g, ' ').toLowerCase();
    assert.match(sql, /select plan\(/);
    assert.match(sql, /table_privs_are/);
  });
});
