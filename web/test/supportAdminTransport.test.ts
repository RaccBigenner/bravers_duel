import { describe, expect, it } from 'vitest';
import {
  BrowserSupportAdminTransport,
  SupportAdminTransportError,
} from '../src/online/supportAdminTransport';
import { ONLINE_CLIENT_HEADER, ONLINE_CLIENT_HEADER_VALUE } from '../src/online/matchTransport';

function ticket(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    ticketId: '11111111-1111-4111-8111-111111111111',
    receiptId: 'SUP-20260812-000001',
    category: 'bug',
    kind: 'response_required',
    status: 'open',
    body: '対戦中にカードが引けません',
    submittedAtEpochMs: 1_000,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function message(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    messageId: '1',
    sender: 'admin',
    body: 'ご連絡ありがとうございます。確認しています。',
    createdAtEpochMs: 1_000,
    ...overrides,
  };
}

describe('OLG-406 残り: supportAdminTransport', () => {
  it('listTicketsはsame-origin POST /support/admin/tickets/listへAuthorization: Bearerを付けて送る', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const transport = new BrowserSupportAdminTransport({
      fetch: async (input, init = {}) => {
        calls.push({ input: String(input), init });
        return jsonResponse({ type: 'supportTicketAdminList', tickets: [ticket()] });
      },
    });
    const result = await transport.listTickets('secret-token', { status: 'open', before: null, limit: null });
    expect(result).toEqual([ticket()]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toBe('/support/admin/tickets/list');
    expect(calls[0]?.init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
    expect(calls[0]?.init.body).toBe(JSON.stringify({ status: 'open', before: null, limit: null }));
    const headers = new Headers(calls[0]?.init.headers);
    expect(headers.get('Authorization')).toBe('Bearer secret-token');
    expect(headers.get(ONLINE_CLIENT_HEADER)).toBe(ONLINE_CLIENT_HEADER_VALUE);
  });

  it('updateStatusはticketId/status/noteをそのまま送りレスポンスのticketId/statusを返す', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const transport = new BrowserSupportAdminTransport({
      fetch: async (input, init = {}) => {
        calls.push({ input: String(input), init });
        return jsonResponse({ ticketId: ticket().ticketId, status: 'in_progress' });
      },
    });
    const result = await transport.updateStatus('secret-token', {
      ticketId: ticket().ticketId as string,
      status: 'in_progress',
      note: '対応開始',
    });
    expect(result).toEqual({ ticketId: ticket().ticketId, status: 'in_progress' });
    expect(calls[0]?.input).toBe('/support/admin/tickets/status');
    expect(calls[0]?.init.body).toBe(
      JSON.stringify({ ticketId: ticket().ticketId, status: 'in_progress', note: '対応開始' }),
    );
  });

  it('トークン不正・未設定・見つからないの各errorコードをSupportAdminTransportErrorへ写す', async () => {
    const invalid = new BrowserSupportAdminTransport({
      fetch: async () => jsonResponse({ error: 'SUPPORT_TICKET_ADMIN_TOKEN_INVALID' }, 403),
    });
    await expect(
      invalid.listTickets('bad-token', { status: null, before: null, limit: null }),
    ).rejects.toMatchObject({ code: 'SUPPORT_TICKET_ADMIN_TOKEN_INVALID', status: 403 });

    const unavailable = new BrowserSupportAdminTransport({
      fetch: async () => jsonResponse({ error: 'SUPPORT_TICKET_ADMIN_UNAVAILABLE' }, 503),
    });
    await expect(
      unavailable.listTickets('token', { status: null, before: null, limit: null }),
    ).rejects.toMatchObject({ code: 'SUPPORT_TICKET_ADMIN_UNAVAILABLE', status: 503 });

    const notFound = new BrowserSupportAdminTransport({
      fetch: async () => jsonResponse({ error: 'SUPPORT_TICKET_NOT_FOUND' }, 404),
    });
    await expect(
      notFound.updateStatus('token', { ticketId: ticket().ticketId as string, status: 'closed', note: null }),
    ).rejects.toMatchObject({ code: 'SUPPORT_TICKET_NOT_FOUND', status: 404 });
  });

  it('未知のerrorコード・破損bodyはfail closedでSUPPORT_ADMIN_UNAVAILABLEにする', async () => {
    const unknownCode = new BrowserSupportAdminTransport({
      fetch: async () => jsonResponse({ error: 'SOMETHING_NEW' }, 500),
    });
    await expect(
      unknownCode.listTickets('token', { status: null, before: null, limit: null }),
    ).rejects.toMatchObject({ code: 'SUPPORT_ADMIN_UNAVAILABLE' });

    const malformed200 = new BrowserSupportAdminTransport({
      fetch: async () => jsonResponse({ type: 'supportTicketAdminList', tickets: [{ bad: true }] }),
    });
    await expect(
      malformed200.listTickets('token', { status: null, before: null, limit: null }),
    ).rejects.toMatchObject({ code: 'SUPPORT_ADMIN_UNAVAILABLE' });
  });

  it('listMessagesはsame-origin POST /support/admin/tickets/messagesへticketIdを送る', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const transport = new BrowserSupportAdminTransport({
      fetch: async (input, init = {}) => {
        calls.push({ input: String(input), init });
        return jsonResponse({ type: 'supportMessageList', messages: [message()] });
      },
    });
    const result = await transport.listMessages('secret-token', ticket().ticketId as string);
    expect(result).toEqual([message()]);
    expect(calls[0]?.input).toBe('/support/admin/tickets/messages');
    expect(calls[0]?.init.body).toBe(JSON.stringify({ ticketId: ticket().ticketId }));
    const headers = new Headers(calls[0]?.init.headers);
    expect(headers.get('Authorization')).toBe('Bearer secret-token');
  });

  it('replyはsame-origin POST /support/admin/tickets/replyへticketId/bodyを送り、返信メッセージを返す', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const transport = new BrowserSupportAdminTransport({
      fetch: async (input, init = {}) => {
        calls.push({ input: String(input), init });
        return jsonResponse(message());
      },
    });
    const result = await transport.reply('secret-token', {
      ticketId: ticket().ticketId as string,
      body: 'ご返信します',
    });
    expect(result).toEqual(message());
    expect(calls[0]?.input).toBe('/support/admin/tickets/reply');
    expect(calls[0]?.init.body).toBe(
      JSON.stringify({ ticketId: ticket().ticketId, body: 'ご返信します' }),
    );
  });

  it('replyは破損した単一message応答をfail closedでSUPPORT_ADMIN_UNAVAILABLEにする', async () => {
    const transport = new BrowserSupportAdminTransport({
      fetch: async () => jsonResponse({ bad: true }),
    });
    await expect(
      transport.reply('token', { ticketId: ticket().ticketId as string, body: 'ご返信します' }),
    ).rejects.toMatchObject({ code: 'SUPPORT_ADMIN_UNAVAILABLE' });
  });

  it('fetch自体が失敗したらNETWORKにする', async () => {
    const transport = new BrowserSupportAdminTransport({
      fetch: async () => { throw new TypeError('network down'); },
    });
    await expect(
      transport.listTickets('token', { status: null, before: null, limit: null }),
    ).rejects.toBeInstanceOf(SupportAdminTransportError);
    await expect(
      transport.listTickets('token', { status: null, before: null, limit: null }),
    ).rejects.toMatchObject({ code: 'NETWORK' });
  });
});
