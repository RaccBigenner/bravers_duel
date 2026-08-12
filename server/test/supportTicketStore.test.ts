import { describe, expect, it, vi } from 'vitest';
import type { SessionStoreCredential } from '../src/auth/supabaseSessionStore';
import { SupabaseSupportTicketStore, SupportTicketStoreError } from '../src/support/supportTicketStore';

const SECRET = 'sb_secret_server-only-sentinel';
const credential: SessionStoreCredential = {
  environment: 'local',
  supabaseUrl: 'http://127.0.0.1:54321',
  secretKey: SECRET,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const TICKET_ID = '55555555-6666-4777-8888-999999999999';

const TICKET_ROW = {
  ticket_id: TICKET_ID,
  receipt_id: 'SUP-20260811-000000',
  category: 'bug',
  kind: 'response_required',
  status: 'open',
  body: 'ログインできません',
  submitted_at: '2026-08-11T00:00:00.000Z',
};

describe('OLG-406残り SupabaseSupportTicketStore(管理画面キュー)', () => {
  it('listTicketsはstatus/before/limitをRPCへ渡し、応答を型変換して返す', async () => {
    const fetchMock = vi.fn(async () => json([TICKET_ROW]));
    const store = new SupabaseSupportTicketStore(credential, { fetch: fetchMock });

    await expect(
      store.listTickets({ status: 'open', beforeIsoTimestamp: '2026-08-11T12:00:00Z', limit: 10 }),
    ).resolves.toEqual([
      {
        ticketId: TICKET_ID,
        receiptId: 'SUP-20260811-000000',
        category: 'bug',
        kind: 'response_required',
        status: 'open',
        body: 'ログインできません',
        submittedAt: '2026-08-11T00:00:00.000Z',
      },
    ]);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:54321/rest/v1/rpc/list_support_tickets');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('apikey')).toBe(SECRET);
    expect(JSON.parse(init.body as string)).toEqual({
      p_status: 'open',
      p_before: '2026-08-11T12:00:00Z',
      p_limit: 10,
    });
  });

  it('listTicketsはfilter省略時にnullを渡す', async () => {
    const fetchMock = vi.fn(async () => json([]));
    const store = new SupabaseSupportTicketStore(credential, { fetch: fetchMock });

    await expect(store.listTickets({ limit: 50 })).resolves.toEqual([]);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ p_status: null, p_before: null, p_limit: 50 });
  });

  it('listTicketsは範囲外のlimit(0/101)を送る前にfail closedで拒否する', async () => {
    const fetchMock = vi.fn(async () => json([]));
    const store = new SupabaseSupportTicketStore(credential, { fetch: fetchMock });

    await expect(store.listTickets({ limit: 0 })).rejects.toBeInstanceOf(SupportTicketStoreError);
    await expect(store.listTickets({ limit: 101 })).rejects.toBeInstanceOf(SupportTicketStoreError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('listTicketsは応答内の未知statusを型不正として拒否する', async () => {
    const fetchMock = vi.fn(async () => json([{ ...TICKET_ROW, status: 'archived' }]));
    const store = new SupabaseSupportTicketStore(credential, { fetch: fetchMock });

    await expect(store.listTickets({ limit: 50 })).rejects.toBeInstanceOf(SupportTicketStoreError);
  });

  it('updateTicketStatusは正常系でticketId/statusを返す', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'updated', ticket_id: TICKET_ID, status: 'in_progress' }));
    const store = new SupabaseSupportTicketStore(credential, { fetch: fetchMock });

    await expect(store.updateTicketStatus(TICKET_ID, 'in_progress', '対応中')).resolves.toEqual({
      state: 'updated',
      ticketId: TICKET_ID,
      status: 'in_progress',
    });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:54321/rest/v1/rpc/update_support_ticket_status');
    expect(JSON.parse(init.body as string)).toEqual({
      p_ticket_id: TICKET_ID,
      p_status: 'in_progress',
      p_note: '対応中',
    });
  });

  it('updateTicketStatusは存在しないticketIdをnot_foundとして返す', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'not_found' }));
    const store = new SupabaseSupportTicketStore(credential, { fetch: fetchMock });

    await expect(store.updateTicketStatus(TICKET_ID, 'closed', null)).resolves.toEqual({
      state: 'not_found',
    });
  });

  it('updateTicketStatusは不正なstatus文字列をRPC送信前にfail closedで拒否する', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'updated' }));
    const store = new SupabaseSupportTicketStore(credential, { fetch: fetchMock });

    await expect(store.updateTicketStatus(TICKET_ID, 'archived', null)).rejects.toBeInstanceOf(
      SupportTicketStoreError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('updateTicketStatusは500字を超えるnoteをRPC送信前にfail closedで拒否する', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'updated' }));
    const store = new SupabaseSupportTicketStore(credential, { fetch: fetchMock });

    await expect(
      store.updateTicketStatus(TICKET_ID, 'open', 'x'.repeat(501)),
    ).rejects.toBeInstanceOf(SupportTicketStoreError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';
  const RECEIPT_ID = 'SUP-20260811-000000';

  it('findTicketIdByReceiptはaccountId/receiptIdをRPCへ渡し、見つかればticketIdを返す', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'found', ticket_id: TICKET_ID }));
    const store = new SupabaseSupportTicketStore(credential, { fetch: fetchMock });

    await expect(store.findTicketIdByReceipt(ACCOUNT_ID, RECEIPT_ID)).resolves.toEqual({
      state: 'found',
      ticketId: TICKET_ID,
    });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:54321/rest/v1/rpc/get_support_ticket_by_receipt');
    expect(JSON.parse(init.body as string)).toEqual({
      p_account_id: ACCOUNT_ID,
      p_receipt_id: RECEIPT_ID,
    });
  });

  it('findTicketIdByReceiptは見つからない(他人のticket含む)場合not_foundを返す', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'not_found' }));
    const store = new SupabaseSupportTicketStore(credential, { fetch: fetchMock });

    await expect(store.findTicketIdByReceipt(ACCOUNT_ID, RECEIPT_ID)).resolves.toEqual({
      state: 'not_found',
    });
  });

  it('findTicketIdByReceiptは不正な形式のaccountId/receiptIdをRPC送信前にfail closedで拒否する', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'not_found' }));
    const store = new SupabaseSupportTicketStore(credential, { fetch: fetchMock });

    await expect(store.findTicketIdByReceipt('not-a-uuid', RECEIPT_ID)).rejects.toBeInstanceOf(
      SupportTicketStoreError,
    );
    await expect(store.findTicketIdByReceipt(ACCOUNT_ID, 'not-a-receipt')).rejects.toBeInstanceOf(
      SupportTicketStoreError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
