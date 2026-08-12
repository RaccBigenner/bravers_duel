import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MIGRATION_NAME = '20260812140000_chat_reports.sql';
const MIGRATION_PATH = join(ROOT, 'server', 'migrations', MIGRATION_NAME);

async function sql() {
  return (await readFile(MIGRATION_PATH, 'utf8')).replace(/\s+/g, ' ').trim().toLowerCase();
}

describe('OLG-501/502 chat_report証跡migration', () => {
  it('Supabaseとserverが同じmigrationを参照する', async () => {
    assert.equal(
      await realpath(join(ROOT, 'supabase', 'migrations', MIGRATION_NAME)),
      await realpath(MIGRATION_PATH),
    );
  });

  it('chat_reportは受付番号形式・分類・チャンネル長・状態・遷移順をDB制約で二重に検査する', async () => {
    const value = await sql();
    assert.match(value, /create table public\.chat_report/);
    assert.match(value, /receipt_id text not null unique/);
    assert.match(
      value,
      /reporter_account_id uuid not null references public\.account \(account_id\) on delete cascade/,
    );
    assert.match(
      value,
      /sender_account_id uuid not null references public\.account \(account_id\) on delete cascade/,
    );
    assert.match(value, /receipt_id ~ '\^rpt-\[0-9\]\{8\}-\[0-9\]\{6\}\$'/);
    assert.match(
      value,
      /category in \(\s*'abusivelanguage', 'discriminationorsexual', 'personalinformation',\s*'threatorselfharm', 'rmtorfraud', 'spam', 'other'\s*\)/,
    );
    assert.match(value, /char_length\(channel_id\) between 1 and 128/);
    assert.match(value, /status in \('open', 'in_progress', 'resolved', 'dismissed'\)/);
    assert.match(value, /resolved_at is null or resolved_at >= reported_at/);
  });

  it('通報対象の証跡(target_message/context)はjsonb形状と長さ上限をDB制約で縛る', async () => {
    const value = await sql();
    assert.match(
      value,
      /jsonb_typeof\(target_message\) = 'object'\s*and octet_length\(target_message::text\) <= 2048/,
    );
    assert.match(
      value,
      /jsonb_typeof\(context_before\) = 'array'\s*and jsonb_array_length\(context_before\) <= 5\s*and octet_length\(context_before::text\) <= 10240/,
    );
    assert.match(
      value,
      /jsonb_typeof\(context_after\) = 'array'\s*and jsonb_array_length\(context_after\) <= 5\s*and octet_length\(context_after::text\) <= 10240/,
    );
    assert.match(value, /sender_account_id <> reporter_account_id/);
  });

  it('Data APIの全roleからtable DMLを外し、限定RPCだけをservice_roleへ許可する', async () => {
    const value = await sql();
    assert.match(value, /alter table public\.chat_report enable row level security/);
    assert.match(
      value,
      /revoke all on table public\.chat_report from public, anon, authenticated, service_role/,
    );
    assert.doesNotMatch(value, /create policy/);
    assert.doesNotMatch(value, /grant (?:select|insert|update|delete)[^;]* on table[^;]* to service_role/);
    assert.doesNotMatch(value, /grant [^;]* to (?:anon|authenticated)/);

    const start = value.indexOf('create or replace function public.submit_chat_report(');
    const end = value.indexOf('$$;', start);
    assert.ok(start >= 0 && end > start);
    const definition = value.slice(start, end);
    assert.match(definition, /security definer/);
    assert.match(definition, /set search_path = ''/);
    assert.match(
      value,
      /revoke all on function public\.submit_chat_report\(\s*uuid, uuid, text, text, text, jsonb, jsonb, jsonb, timestamptz\s*\) from public, anon, authenticated, service_role/,
    );
    assert.match(
      value,
      /grant execute on function public\.submit_chat_report\(\s*uuid, uuid, text, text, text, jsonb, jsonb, jsonb, timestamptz\s*\) to service_role/,
    );
  });

  it('入力不正はraise exception、自己通報とaccount不在はinvalid、受付番号衝突はreceipt_conflictを返す', async () => {
    const value = await sql();
    const start = value.indexOf('create or replace function public.submit_chat_report(');
    const end = value.indexOf('$$;', start);
    const definition = value.slice(start, end);

    assert.match(definition, /raise exception using errcode = '22023', message = 'invalid_chat_report_input'/);
    assert.match(definition, /if p_reporter_account_id = p_sender_account_id then/);
    assert.match(
      definition,
      /if not exists \(select 1 from public\.account where account_id = p_reporter_account_id\)\s*or not exists \(select 1 from public\.account where account_id = p_sender_account_id\)\s*then/,
    );
    assert.match(definition, /when unique_violation then/);
    assert.match(definition, /return jsonb_build_object\('state', 'receipt_conflict'\)/);
    assert.match(definition, /return jsonb_build_object\(\s*'state', 'created'/);
  });
});
