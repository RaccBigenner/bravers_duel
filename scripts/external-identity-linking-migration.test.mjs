import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MIGRATION_NAME = '20260808150000_external_identity_linking.sql';
const MIGRATION_PATH = join(ROOT, 'server', 'migrations', MIGRATION_NAME);
const DB_TEST_PATH = join(ROOT, 'server', 'test', 'db', 'external_identity_linking.test.sql');

async function normalizedMigration() {
  return (await readFile(MIGRATION_PATH, 'utf8')).replace(/\s+/g, ' ').trim().toLowerCase();
}

describe('OLG-112 external identity linking migration', () => {
  it('Supabase CLIとserverが同じmigration正本を見る', async () => {
    const serverMigration = await realpath(MIGRATION_PATH);
    const supabaseMigration = await realpath(join(ROOT, 'supabase', 'migrations', MIGRATION_NAME));

    assert.equal(supabaseMigration, serverMigration);
  });

  it('external_identityは(issuer, subject)一意で自動マージしない', async () => {
    const sql = await normalizedMigration();

    assert.match(
      sql,
      /add constraint external_identity_issuer_subject_unique unique \(issuer, subject\)/,
    );
    assert.match(
      sql,
      /add constraint external_identity_account_provider_unique unique \(account_id, provider\)/,
    );
    assert.match(sql, /constraint external_identity_provider_allowlist check \(provider in \('google', 'line'\)\)/);
  });

  it('external_identityとidentity_link_attemptはData APIから直接read/writeできない', async () => {
    const sql = await normalizedMigration();

    assert.match(sql, /alter table public\.external_identity enable row level security/);
    assert.match(
      sql,
      /revoke all on table public\.external_identity from public, anon, authenticated, service_role/,
    );
    assert.match(sql, /grant select on table public\.external_identity to service_role/);

    assert.match(sql, /alter table public\.identity_link_attempt enable row level security/);
    assert.match(
      sql,
      /revoke all on table public\.identity_link_attempt\s*from public, anon, authenticated, service_role/,
    );
    // identity_link_attemptはapp_session同様、service_roleにも直接read権限を与えない。
    assert.doesNotMatch(sql, /grant select on table public\.identity_link_attempt/);
    assert.doesNotMatch(sql, /create policy/);
    assert.doesNotMatch(sql, /grant [^;]* to (?:anon|authenticated)/);
  });

  it('3つのRPCはSECURITY DEFINER・空search_pathで、直接executeを許さない', async () => {
    const sql = await normalizedMigration();
    const rpcNames = [
      'begin_identity_link_attempt',
      'claim_identity_link_attempt',
      'finalize_identity_link',
    ];

    for (const name of rpcNames) {
      const definitionIndex = sql.indexOf(`create or replace function public.${name}(`);
      assert.ok(definitionIndex >= 0, `${name} is defined`);
      const nextDefinitionIndex = sql.indexOf('create or replace function public.', definitionIndex + 1);
      const revokeIndex = sql.indexOf(`revoke all on function public.${name}(`, definitionIndex);
      assert.ok(revokeIndex >= 0, `${name} has a revoke statement`);
      if (nextDefinitionIndex >= 0) {
        assert.ok(revokeIndex < nextDefinitionIndex, `${name} is revoked before the next function definition`);
      }
      assert.match(
        sql,
        new RegExp(`revoke all on function public\\.${name}\\([^)]*\\)\\s*from public, anon, authenticated, service_role`),
      );
    }

    const definerCount = (sql.match(/security definer\s*set search_path = ''/g) ?? []).length;
    assert.equal(definerCount, 3, 'all 3 RPCs are SECURITY DEFINER with an empty search_path');
  });

  it('finalizeはaccountの匿名フラグ解除・保護・クールダウンを同一transactionで書く', async () => {
    const sql = await normalizedMigration();

    assert.match(sql, /set is_anonymous = false, retention_protected = true, identity_link_cooldown_until = v_cooldown_until/);
  });

  it('finalizeは別accountに紐付く(issuer, subject)を拒否し、同一accountの再送は冪等に扱う', async () => {
    const sql = await normalizedMigration();

    assert.match(sql, /identity_already_linked_elsewhere/);
    assert.match(sql, /v_existing\.account_id <> v_attempt\.account_id/);
  });

  it('実stack受入で構造・権限・RPCの原子性まで検査する', async () => {
    const sql = (await readFile(DB_TEST_PATH, 'utf8')).replace(/\s+/g, ' ').toLowerCase();

    assert.match(sql, /select plan\(36\)/);
    assert.match(sql, /provider_already_linked/);
    assert.match(sql, /identity_already_linked_elsewhere/);
    assert.match(sql, /link_attempt_not_found/);
    assert.match(sql, /the rejected cross-account finalize left no external_identity row for account b/);
  });
});
