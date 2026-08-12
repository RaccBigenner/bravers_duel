import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MIGRATION_NAME = '20260811100000_rating.sql';
const MIGRATION_PATH = join(ROOT, 'server', 'migrations', MIGRATION_NAME);

async function normalizedMigration() {
  return (await readFile(MIGRATION_PATH, 'utf8')).replace(/\s+/g, ' ').trim().toLowerCase();
}

describe('OLG-404 レート(Glicko-2)migration', () => {
  it('Supabase CLIとserverが同じmigration正本を見る', async () => {
    assert.equal(
      await realpath(join(ROOT, 'supabase', 'migrations', MIGRATION_NAME)),
      await realpath(MIGRATION_PATH),
    );
  });

  it('rating/rating_historyがData APIから直接read/writeできない', async () => {
    const sql = await normalizedMigration();
    for (const table of ['rating', 'rating_history']) {
      assert.match(
        sql,
        new RegExp(`alter table public\\.${table} enable row level security`),
        `${table} enables RLS`,
      );
      assert.match(
        sql,
        new RegExp(
          `revoke all on table public\\.${table} from public, anon, authenticated, service_role`,
        ),
        `${table} revokes all before re-granting`,
      );
      assert.match(
        sql,
        new RegExp(`grant select on table public\\.${table} to service_role`),
        `${table} grants service_role read-only`,
      );
    }
    assert.doesNotMatch(sql, /create policy/);
    assert.doesNotMatch(sql, /grant [^;]* to (?:anon|authenticated)/);
    assert.doesNotMatch(
      sql,
      /grant (?:insert|update|delete)[^;]* on table[^;]* to service_role/,
    );
  });

  it('rating_historyは過去行を更新/削除せず、match_id×accountで冪等化する', async () => {
    const sql = await normalizedMigration();
    assert.doesNotMatch(sql, /update public\.rating_history/);
    assert.doesNotMatch(sql, /delete from public\.rating_history/);
    assert.match(sql, /constraint rating_history_idempotent_match unique \(match_id, account_id\)/);
    assert.match(sql, /constraint rating_history_score_valid check \(score in \(0, 0\.5, 1\)\)/);
    assert.match(sql, /constraint rating_history_no_self_match check \(account_id <> opponent_account_id\)/);
  });

  it('ratingの初期値は設計どおりrating 1500/RD 350/volatility 0.06', async () => {
    const sql = await normalizedMigration();
    assert.match(sql, /rating double precision not null default 1500/);
    assert.match(sql, /rating_deviation double precision not null default 350/);
    assert.match(sql, /volatility double precision not null default 0\.06/);
  });

  it('record_match_rating_resultは両account行をfor updateでlockしCASで確定する', async () => {
    const sql = await normalizedMigration();
    const start = sql.indexOf('create or replace function public.record_match_rating_result(');
    const end = sql.indexOf('$$;', start);
    assert.ok(start >= 0 && end > start);
    const definition = sql.slice(start, end);
    assert.match(definition, /security definer/);
    assert.match(definition, /set search_path = ''/);
    assert.match(definition, /for update/);
    assert.match(definition, /'state', 'state_mismatch'/);
    assert.match(definition, /'state', 'replay'/);
    assert.match(definition, /'state', 'recorded'/);
    assert.match(definition, /rating_result_input_invalid/);
    assert.match(definition, /rating_result_partial_history/);
    assert.match(definition, /rating_result_replay_mismatch/);
  });

  it('record_match_rating_resultは常にaccount_id昇順でlockしdeadlockを避ける', async () => {
    const sql = await normalizedMigration();
    const start = sql.indexOf('create or replace function public.record_match_rating_result(');
    const end = sql.indexOf('$$;', start);
    const definition = sql.slice(start, end);
    assert.match(definition, /if p_account_id_a < p_account_id_b then/);
  });

  it('record_match_rating_resultの実行権限はservice_roleのみ', async () => {
    const sql = await normalizedMigration();
    assert.match(
      sql,
      /revoke all on function public\.record_match_rating_result\(/,
    );
    assert.match(
      sql,
      /grant execute on function public\.record_match_rating_result\([^)]*\) to service_role/s,
    );
  });
});
