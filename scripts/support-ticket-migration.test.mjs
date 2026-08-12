import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MIGRATION_NAME = '20260811110000_support_tickets.sql';
const MIGRATION_PATH = join(ROOT, 'server', 'migrations', MIGRATION_NAME);

async function sql() {
  return (await readFile(MIGRATION_PATH, 'utf8')).replace(/\s+/g, ' ').trim().toLowerCase();
}

describe('OLG-406 support ticket migration', () => {
  it('Supabaseとserverが同じmigrationを参照する', async () => {
    assert.equal(
      await realpath(join(ROOT, 'supabase', 'migrations', MIGRATION_NAME)),
      await realpath(MIGRATION_PATH),
    );
  });

  it('support_ticketは受付番号形式・種別・kind・本文長・診断情報の形をDB制約で二重に検査する', async () => {
    const value = await sql();
    assert.match(value, /create table public\.support_ticket/);
    assert.match(value, /receipt_id text not null unique/);
    assert.match(
      value,
      /account_id uuid not null references public\.account \(account_id\) on delete cascade/,
    );
    assert.match(value, /receipt_id ~ '\^sup-\[0-9\]\{8\}-\[0-9\]\{6\}\$'/);
    assert.match(
      value,
      /category in \('bug', 'rule', 'balance', 'ui', 'account', 'match_trade', 'request', 'other'\)/,
    );
    assert.match(value, /kind in \('response_required', 'feedback_only'\)/);
    assert.match(value, /char_length\(body\) between 1 and 4000/);
    assert.match(
      value,
      /jsonb_typeof\(diagnostics\) = 'object' and octet_length\(diagnostics::text\) <= 4096/,
    );
  });

  it('プレイヤー通報キュー(G5)とは別のqueue列を持つ', async () => {
    const value = await sql();
    assert.match(value, /queue text not null default 'support'/);
    assert.match(value, /constraint support_ticket_queue check \(queue = 'support'\)/);
  });

  it('Data APIの全roleからtable DMLを外し、限定RPCだけをservice_roleへ許可する', async () => {
    const value = await sql();
    assert.match(value, /alter table public\.support_ticket enable row level security/);
    assert.match(
      value,
      /revoke all on table public\.support_ticket from public, anon, authenticated, service_role/,
    );
    assert.doesNotMatch(value, /create policy/);
    assert.doesNotMatch(value, /grant (?:select|insert|update|delete)[^;]* to service_role/);
    assert.doesNotMatch(value, /grant [^;]* to (?:anon|authenticated)/);

    const start = value.indexOf('create or replace function public.submit_support_ticket(');
    const end = value.indexOf('$$;', start);
    assert.ok(start >= 0 && end > start);
    const definition = value.slice(start, end);
    assert.match(definition, /security definer/);
    assert.match(definition, /set search_path = ''/);
    assert.match(
      value,
      /revoke all on function public\.submit_support_ticket\(uuid, text, text, text, text, jsonb, timestamptz\) from public, anon, authenticated, service_role/,
    );
    assert.match(
      value,
      /grant execute on function public\.submit_support_ticket\(uuid, text, text, text, text, jsonb, timestamptz\) to service_role/,
    );
  });

  it('受付番号の衝突はfail-closedで呼び出し側の再送に委ね、account不在時はinvalidを返す', async () => {
    const value = await sql();
    const start = value.indexOf('create or replace function public.submit_support_ticket(');
    const end = value.indexOf('$$;', start);
    const definition = value.slice(start, end);

    assert.match(definition, /when unique_violation then/);
    assert.match(definition, /return jsonb_build_object\('state', 'receipt_conflict'\)/);
    assert.match(
      definition,
      /if not exists \(select 1 from public\.account where account_id = p_account_id\) then/,
    );
    assert.match(definition, /return jsonb_build_object\('state', 'invalid'\)/);
    assert.match(definition, /return jsonb_build_object\(\s*'state', 'created'/);
  });
});
