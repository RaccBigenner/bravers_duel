import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MIGRATION_NAME = '20260812140000_support_ticket_messages.sql';
const MIGRATION_PATH = join(ROOT, 'server', 'migrations', MIGRATION_NAME);

async function sql() {
  return (await readFile(MIGRATION_PATH, 'utf8')).replace(/\s+/g, ' ').trim().toLowerCase();
}

function functionBody(value, signature) {
  const start = value.indexOf(signature);
  const end = value.indexOf('$$;', start);
  assert.ok(start >= 0 && end > start, `${signature} not found`);
  return value.slice(start, end);
}

describe('OLG-406 残り: support_message(返信スレッド) migration', () => {
  it('Supabaseとserverが同じmigrationを参照する', async () => {
    assert.equal(
      await realpath(join(ROOT, 'supabase', 'migrations', MIGRATION_NAME)),
      await realpath(MIGRATION_PATH),
    );
  });

  it('support_messageはticket_id外部キー・sender/body長の制約を持つ', async () => {
    const value = await sql();
    assert.match(value, /create table public\.support_message/);
    assert.match(
      value,
      /ticket_id uuid not null references public\.support_ticket \(ticket_id\) on delete cascade/,
    );
    assert.match(value, /constraint support_message_sender check \(sender in \('admin', 'player'\)\)/);
    assert.match(
      value,
      /constraint support_message_body_length check \(char_length\(body\) between 1 and 2000\)/,
    );
  });

  it('Data APIの全roleからsupport_messageのtable DMLを外し、限定RPCだけをservice_roleへ許可する', async () => {
    const value = await sql();
    assert.match(value, /alter table public\.support_message enable row level security/);
    assert.match(
      value,
      /revoke all on table public\.support_message from public, anon, authenticated, service_role/,
    );
    assert.doesNotMatch(value, /create policy/);
    assert.doesNotMatch(value, /grant (?:select|insert|update|delete)[^;]* to service_role/);
    assert.doesNotMatch(value, /grant [^;]* to (?:anon|authenticated)/);

    for (const fn of ['list_support_messages(uuid)', 'submit_support_message(uuid, text, text)']) {
      const escaped = fn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      assert.match(
        value,
        new RegExp(`revoke all on function public\\.${escaped}\\s+from public, anon, authenticated, service_role`),
        `${fn} revokes all`,
      );
      assert.match(
        value,
        new RegExp(`grant execute on function public\\.${escaped} to service_role`),
        `${fn} grants service_role only`,
      );
    }
  });

  it('list_support_messagesはticketが無ければnot_found、あればcreated_at昇順で返す', async () => {
    const value = await sql();
    const body = functionBody(value, 'create or replace function public.list_support_messages(');
    assert.match(body, /if p_ticket_id is null then/);
    assert.match(
      body,
      /if not exists \(\s*select 1 from public\.support_ticket where ticket_id = p_ticket_id and queue = 'support'\s*\) then/,
    );
    assert.match(body, /return jsonb_build_object\('state', 'not_found'\)/);
    assert.match(body, /order by m\.created_at asc, m\.message_id asc/);
  });

  it('submit_support_messageはsender/body長をfail-closedで検査し、存在しないticketはnot_found', async () => {
    const value = await sql();
    const body = functionBody(value, 'create or replace function public.submit_support_message(');
    assert.match(body, /p_sender not in \('admin', 'player'\)/);
    assert.match(body, /char_length\(p_body\) not between 1 and 2000/);
    assert.match(body, /return jsonb_build_object\('state', 'not_found'\)/);
    assert.match(body, /insert into public\.support_message \(ticket_id, sender, body\)/);
    assert.match(body, /return jsonb_build_object\(\s*'state', 'created',/);
  });
});
