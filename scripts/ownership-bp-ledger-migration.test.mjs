import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MIGRATION_NAME = '20260807140000_ownership_bp_ledger.sql';
const MIGRATION_PATH = join(ROOT, 'server', 'migrations', MIGRATION_NAME);
const DB_TEST_PATH = join(ROOT, 'server', 'test', 'db', 'ownership_bp_ledger.test.sql');

async function normalizedMigration() {
  return (await readFile(MIGRATION_PATH, 'utf8')).replace(/\s+/g, ' ').trim().toLowerCase();
}

describe('OLG-200 ownership/BP ledger migration', () => {
  it('Supabase CLIとserverが同じmigration正本を見る', async () => {
    assert.equal(
      await realpath(join(ROOT, 'supabase', 'migrations', MIGRATION_NAME)),
      await realpath(MIGRATION_PATH),
    );
  });

  it('card_instance/ownership_event/bp_wallet/bp_ledgerがData APIから直接read/writeできない', async () => {
    const sql = await normalizedMigration();
    for (const table of ['card_instance', 'ownership_event', 'bp_wallet', 'bp_ledger']) {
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

  it('ownership_eventは過去行を更新/削除せず、instance×referenceで冪等化する', async () => {
    const sql = await normalizedMigration();
    assert.doesNotMatch(sql, /update public\.ownership_event/);
    assert.doesNotMatch(sql, /delete from public\.ownership_event/);
    assert.match(
      sql,
      /constraint ownership_event_idempotent_reference unique \(instance_id, reference_type, reference_id\)/,
    );
    assert.match(sql, /previous_hash bytea/);
    assert.match(sql, /event_hash bytea not null/);
  });

  it('bp_ledgerは過去行を更新/削除せず、idempotency_keyで一意化する', async () => {
    const sql = await normalizedMigration();
    assert.doesNotMatch(sql, /update public\.bp_ledger/);
    assert.doesNotMatch(sql, /delete from public\.bp_ledger/);
    assert.match(sql, /constraint bp_ledger_idempotency_key_unique unique \(idempotency_key\)/);
    assert.match(sql, /constraint bp_ledger_balance_after_non_negative check \(balance_after >= 0\)/);
  });

  it('accountと同じtransactionでwalletを作るtriggerをbackfillし、search_pathを固定する', async () => {
    const sql = await normalizedMigration();
    const start = sql.indexOf('create function public.handle_new_account_bp_wallet()');
    const end = sql.indexOf('$$;', start);
    assert.ok(start >= 0 && end > start);
    const definition = sql.slice(start, end);
    assert.match(definition, /security definer/);
    assert.match(definition, /set search_path = ''/);
    assert.match(
      sql,
      /revoke all on function public\.handle_new_account_bp_wallet\(\) from public, anon, authenticated, service_role/,
    );

    const lockIndex = sql.indexOf('lock table public.account in share row exclusive mode');
    const backfillIndex = sql.indexOf(
      'insert into public.bp_wallet (account_id) select account.account_id from public.account as account',
    );
    const triggerIndex = sql.indexOf('create trigger on_account_created_create_bp_wallet');
    assert.ok(lockIndex >= 0, 'existing accounts are locked before backfill');
    assert.ok(lockIndex < backfillIndex, 'backfill runs after the account lock');
    assert.ok(backfillIndex < triggerIndex, 'trigger is installed without a concurrent insert gap');
  });

  it('issue_card_instanceは未検証入力を拒否し、同一instance_idの再送だけreplayを返す', async () => {
    const sql = await normalizedMigration();
    const start = sql.indexOf('create or replace function public.issue_card_instance(');
    const end = sql.indexOf('$$;', start);
    assert.ok(start >= 0 && end > start);
    const definition = sql.slice(start, end);
    assert.match(definition, /security definer/);
    assert.match(definition, /set search_path = ''/);
    assert.match(definition, /card_instance_issue_input_invalid/);
    assert.match(definition, /card_instance_issue_conflict/);
    assert.match(definition, /'state', 'replay'/);
    assert.match(definition, /'state', 'issued'/);
    assert.match(definition, /exception when unique_violation/);
    assert.match(
      sql,
      /grant execute on function public\.issue_card_instance\(\s*uuid, text, text, uuid, text, text, text, text, text, text, text, text\s*\) to service_role/,
    );
  });

  it('transfer_card_instanceはcard_instance行lock後にexpected状態を再検査し、不一致はfail closedで返す', async () => {
    const sql = await normalizedMigration();
    const start = sql.indexOf('create or replace function public.transfer_card_instance(');
    const end = sql.indexOf('$$;', start);
    assert.ok(start >= 0 && end > start);
    const definition = sql.slice(start, end);
    assert.match(definition, /for update/);
    assert.match(definition, /'state', 'state_mismatch'/);
    assert.match(definition, /'state', 'replay'/);
    assert.match(definition, /'state', 'transferred'/);
    assert.match(definition, /ownership_transfer_conflict/);
    assert.match(
      sql,
      /grant execute on function public\.transfer_card_instance\(\s*uuid, text, uuid, text, text, uuid, text, text, text, text, text\s*\) to service_role/,
    );
  });

  it('record_bp_transactionはwallet行lock後に残高を再計算し、負残高はfail closedで返す', async () => {
    const sql = await normalizedMigration();
    const start = sql.indexOf('create or replace function public.record_bp_transaction(');
    const end = sql.indexOf('$$;', start);
    assert.ok(start >= 0 && end > start);
    const definition = sql.slice(start, end);
    assert.match(definition, /for update/);
    assert.match(definition, /'state', 'insufficient_balance'/);
    assert.match(definition, /'state', 'recorded'/);
    assert.match(definition, /'state', 'replay'/);
    assert.match(definition, /bp_ledger_conflict/);
    assert.match(definition, /exception when unique_violation/);
    assert.match(
      sql,
      /grant execute on function public\.record_bp_transaction\(uuid, bigint, text, text, text, text\) to service_role/,
    );
  });

  it('実stack受入で構造/権限/原子性を検査するpgTAPファイルが揃っている', async () => {
    const sql = (await readFile(DB_TEST_PATH, 'utf8')).replace(/\s+/g, ' ').toLowerCase();
    assert.match(sql, /select plan\(/);
    assert.match(sql, /table_privs_are/);
  });
});
