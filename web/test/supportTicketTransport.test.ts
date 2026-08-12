import { describe, expect, it } from 'vitest';
import {
  BrowserSupportTicketTransport,
  SupportTicketTransportError,
} from '../src/online/supportTicketTransport';
import { ONLINE_CLIENT_HEADER, ONLINE_CLIENT_HEADER_VALUE } from '../src/online/matchTransport';

function submission() {
  return {
    category: 'bug' as const,
    kind: 'response_required' as const,
    body: '対戦中にカードが引けません',
    diagnostics: {},
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('OLG-406: supportTicketTransport', () => {
  it('submitはsame-origin POST /support/ticketへ入力をそのまま送りSupportTicketResponseへ解釈する', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const transport = new BrowserSupportTicketTransport({
      fetch: async (input, init = {}) => {
        calls.push({ input: String(input), init });
        return jsonResponse({ type: 'supportTicket', receiptId: 'SUP-20260811-000001', kind: 'response_required' });
      },
    });
    const result = await transport.submit(submission());
    expect(result).toEqual({ type: 'supportTicket', receiptId: 'SUP-20260811-000001', kind: 'response_required' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toBe('/support/ticket');
    expect(calls[0]?.init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
    expect(calls[0]?.init.body).toBe(JSON.stringify(submission()));
    expect(new Headers(calls[0]?.init.headers).get(ONLINE_CLIENT_HEADER)).toBe(ONLINE_CLIENT_HEADER_VALUE);
  });

  it('サーバーの{error}コードをSupportTicketTransportErrorへ写す', async () => {
    const transport = new BrowserSupportTicketTransport({
      fetch: async () => jsonResponse({ error: 'BODY_TOO_LONG' }, 400),
    });
    await expect(transport.submit(submission())).rejects.toMatchObject({
      code: 'BODY_TOO_LONG',
      status: 400,
    });
  });

  it('429はRetry-Afterをms換算しRATE_LIMITEDにする', async () => {
    const transport = new BrowserSupportTicketTransport({
      fetch: async () => new Response('{}', { status: 429, headers: { 'Retry-After': '2' } }),
    });
    await expect(transport.submit(submission())).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      retryAfterMs: 2_000,
    });
  });

  it('未知のerrorコード・破損bodyはfail closedでSUPPORT_ACCESS_UNAVAILABLEにする', async () => {
    const unknownCode = new BrowserSupportTicketTransport({
      fetch: async () => jsonResponse({ error: 'SOMETHING_NEW' }, 500),
    });
    await expect(unknownCode.submit(submission())).rejects.toMatchObject({
      code: 'SUPPORT_ACCESS_UNAVAILABLE',
    });

    const malformed200 = new BrowserSupportTicketTransport({
      fetch: async () => jsonResponse({ type: 'supportTicket', receiptId: 'bad', kind: 'response_required' }),
    });
    await expect(malformed200.submit(submission())).rejects.toMatchObject({
      code: 'SUPPORT_ACCESS_UNAVAILABLE',
    });
  });

  it('fetch自体が失敗したらNETWORKにする', async () => {
    const transport = new BrowserSupportTicketTransport({
      fetch: async () => { throw new TypeError('network down'); },
    });
    await expect(transport.submit(submission())).rejects.toBeInstanceOf(SupportTicketTransportError);
    await expect(transport.submit(submission())).rejects.toMatchObject({ code: 'NETWORK' });
  });

  it('getThreadはsame-origin POST /support/ticket/threadへreceiptIdを送りメッセージ配列を返す', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const message = { messageId: '1', sender: 'admin' as const, body: '確認しています', createdAtEpochMs: 1_723_000_000_000 };
    const transport = new BrowserSupportTicketTransport({
      fetch: async (input, init = {}) => {
        calls.push({ input: String(input), init });
        return jsonResponse({ type: 'supportMessageList', messages: [message] });
      },
    });
    const result = await transport.getThread('SUP-20260811-000001');
    expect(result).toEqual([message]);
    expect(calls[0]?.input).toBe('/support/ticket/thread');
    expect(calls[0]?.init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
    expect(calls[0]?.init.body).toBe(JSON.stringify({ receiptId: 'SUP-20260811-000001' }));
  });

  it('getThreadは404をSUPPORT_TICKET_NOT_FOUNDへ写す', async () => {
    const transport = new BrowserSupportTicketTransport({
      fetch: async () => jsonResponse({ error: 'SUPPORT_TICKET_NOT_FOUND' }, 404),
    });
    await expect(transport.getThread('SUP-20260811-000001')).rejects.toMatchObject({
      code: 'SUPPORT_TICKET_NOT_FOUND',
      status: 404,
    });
  });

  it('replyはsame-origin POST /support/ticket/replyへreceiptId/bodyを送り投稿されたmessageを返す', async () => {
    const calls: Array<{ input: string; init: RequestInit }> = [];
    const transport = new BrowserSupportTicketTransport({
      fetch: async (input, init = {}) => {
        calls.push({ input: String(input), init });
        return jsonResponse({ messageId: '2', sender: 'player', body: '返信します', createdAtEpochMs: 1_723_000_001_000 });
      },
    });
    const result = await transport.reply('SUP-20260811-000001', '返信します');
    expect(result).toEqual({ messageId: '2', sender: 'player', body: '返信します', createdAtEpochMs: 1_723_000_001_000 });
    expect(calls[0]?.input).toBe('/support/ticket/reply');
    expect(calls[0]?.init.body).toBe(JSON.stringify({ receiptId: 'SUP-20260811-000001', body: '返信します' }));
  });
});
