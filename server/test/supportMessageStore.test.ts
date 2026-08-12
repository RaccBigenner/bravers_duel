import { describe, expect, it, vi } from 'vitest';
import type { SessionStoreCredential } from '../src/auth/supabaseSessionStore';
import { SupabaseSupportMessageStore, SupportMessageStoreError } from '../src/support/supportMessageStore';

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

const MESSAGE_ROW = {
  message_id: 1,
  sender: 'admin',
  body: 'ご連絡ありがとうございます。確認しています。',
  created_at: '2026-08-12T00:00:00.000Z',
};

describe('OLG-406残り SupabaseSupportMessageStore(返信スレッド)', () => {
  it('listMessagesはticketIdをRPCへ渡し、応答を型変換して返す', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'ok', messages: [MESSAGE_ROW] }));
    const store = new SupabaseSupportMessageStore(credential, { fetch: fetchMock });

    await expect(store.listMessages(TICKET_ID)).resolves.toEqual({
      state: 'ok',
      messages: [
        {
          messageId: '1',
          sender: 'admin',
          body: 'ご連絡ありがとうございます。確認しています。',
          createdAt: '2026-08-12T00:00:00.000Z',
        },
      ],
    });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:54321/rest/v1/rpc/list_support_messages');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('apikey')).toBe(SECRET);
    expect(JSON.parse(init.body as string)).toEqual({ p_ticket_id: TICKET_ID });
  });

  it('listMessagesは存在しないticketIdをnot_foundとして返す', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'not_found' }));
    const store = new SupabaseSupportMessageStore(credential, { fetch: fetchMock });

    await expect(store.listMessages(TICKET_ID)).resolves.toEqual({ state: 'not_found' });
  });

  it('listMessagesは不正なticketId形式をRPC送信前にfail closedで拒否する', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'ok', messages: [] }));
    const store = new SupabaseSupportMessageStore(credential, { fetch: fetchMock });

    await expect(store.listMessages('not-a-uuid')).rejects.toBeInstanceOf(SupportMessageStoreError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('listMessagesは応答内の未知senderを型不正として拒否する', async () => {
    const fetchMock = vi.fn(async () =>
      json({ state: 'ok', messages: [{ ...MESSAGE_ROW, sender: 'system' }] }),
    );
    const store = new SupabaseSupportMessageStore(credential, { fetch: fetchMock });

    await expect(store.listMessages(TICKET_ID)).rejects.toBeInstanceOf(SupportMessageStoreError);
  });

  it('postMessageは正常系でmessageIdを文字列化して返す', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'created', ...MESSAGE_ROW, ticket_id: TICKET_ID }));
    const store = new SupabaseSupportMessageStore(credential, { fetch: fetchMock });

    await expect(store.postMessage(TICKET_ID, 'admin', 'ご返信します')).resolves.toEqual({
      state: 'created',
      message: {
        messageId: '1',
        sender: 'admin',
        body: 'ご連絡ありがとうございます。確認しています。',
        createdAt: '2026-08-12T00:00:00.000Z',
      },
    });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:54321/rest/v1/rpc/submit_support_message');
    expect(JSON.parse(init.body as string)).toEqual({
      p_ticket_id: TICKET_ID,
      p_sender: 'admin',
      p_body: 'ご返信します',
    });
  });

  it('postMessageは存在しないticketIdをnot_foundとして返す', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'not_found' }));
    const store = new SupabaseSupportMessageStore(credential, { fetch: fetchMock });

    await expect(store.postMessage(TICKET_ID, 'admin', '本文')).resolves.toEqual({ state: 'not_found' });
  });

  it('postMessageは2001字を超える本文をRPC送信前にfail closedで拒否する', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'created', ...MESSAGE_ROW }));
    const store = new SupabaseSupportMessageStore(credential, { fetch: fetchMock });

    await expect(store.postMessage(TICKET_ID, 'admin', 'x'.repeat(2_001))).rejects.toBeInstanceOf(
      SupportMessageStoreError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('postMessageは不正なsenderをRPC送信前にfail closedで拒否する', async () => {
    const fetchMock = vi.fn(async () => json({ state: 'created', ...MESSAGE_ROW }));
    const store = new SupabaseSupportMessageStore(credential, { fetch: fetchMock });

    await expect(
      store.postMessage(TICKET_ID, 'system' as 'admin', '本文'),
    ).rejects.toBeInstanceOf(SupportMessageStoreError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
