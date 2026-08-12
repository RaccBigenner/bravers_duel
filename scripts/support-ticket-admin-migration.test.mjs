import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MIGRATION_NAME = '20260812100000_support_ticket_admin.sql';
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

describe('OLG-406 残り: support ticket 管理画面キュー migration', () => {
  it('Supabaseとserverが同じmigrationを参照する', async () => {
    assert.equal(
      await realpath(join(ROOT, 'supabase', 'migrations', MIGRATION_NAME)),
      await realpath(MIGRATION_PATH),
    );
  });

  it('support_auditは変化した状態遷移だけを記録する(previous<>newを制約で強制)', async () => {
    const value = await sql();
    assert.match(value, /create table public\.support_audit/);
    assert.match(
      value,
      /ticket_id uuid not null references public\.support_ticket \(ticket_id\) on delete cascade/,
    );
    assert.match(
      value,
      /constraint support_audit_previous_status check \(\s*previous_status in \('open', 'in_progress', 'resolved', 'closed'\)/,
    );
    assert.match(
      value,
      /constraint support_audit_new_status check \(\s*new_status in \('open', 'in_progress', 'resolved', 'closed'\)/,
    );
    assert.match(value, /constraint support_audit_status_changed check \(previous_status <> new_status\)/);
    assert.match(value, /constraint support_audit_note_length check \(note is null or char_length\(note\) <= 500\)/);
  });

  it('Data APIの全roleからsupport_auditのtable DMLを外し、限定RPCだけをservice_roleへ許可する', async () => {
    const value = await sql();
    assert.match(value, /alter table public\.support_audit enable row level security/);
    assert.match(
      value,
      /revoke all on table public\.support_audit from public, anon, authenticated, service_role/,
    );
    assert.doesNotMatch(value, /create policy/);
    assert.doesNotMatch(value, /grant (?:select|insert|update|delete)[^;]* to service_role/);
    assert.doesNotMatch(value, /grant [^;]* to (?:anon|authenticated)/);

    for (const fn of [
      'list_support_tickets(text, timestamptz, int)',
      'update_support_ticket_status(uuid, text, text)',
    ]) {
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

  it('list_support_ticketsはstatus/limitをfail-closedで検査し、queue=supportだけを返す', async () => {
    const value = await sql();
    const body = functionBody(value, 'create or replace function public.list_support_tickets(');
    assert.match(body, /if p_status is not null and p_status not in \('open', 'in_progress', 'resolved', 'closed'\) then/);
    assert.match(body, /if p_limit is null or p_limit < 1 or p_limit > 100 then/);
    assert.match(body, /where queue = 'support'/);
    assert.match(body, /order by submitted_at desc/);
  });

  it('update_support_ticket_statusは無変化の更新でsupport_auditへ挿入しない', async () => {
    const value = await sql();
    const body = functionBody(value, 'create or replace function public.update_support_ticket_status(');
    assert.match(body, /for update/);
    assert.match(body, /if not found then/);
    assert.match(body, /return jsonb_build_object\('state', 'not_found'\)/);
    assert.match(body, /if v_previous_status <> p_status then/);
    assert.match(body, /insert into public\.support_audit \(ticket_id, previous_status, new_status, note\)/);
    assert.match(body, /return jsonb_build_object\('state', 'updated', 'ticket_id', p_ticket_id, 'status', p_status\)/);
  });
});
