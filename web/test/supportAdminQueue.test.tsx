import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it } from 'vitest';
import { SupportAdminQueue } from '../src/pages/SupportAdminQueue';
import {
  SupportAdminTransportError,
  type SupportAdminListQuery,
  type SupportAdminReplyInput,
  type SupportAdminStatusUpdate,
  type SupportAdminTransport,
} from '../src/online/supportAdminTransport';
import type { SupportMessage, SupportTicketAdminSummary, SupportTicketStatus } from '@bravers/protocol';

function message(overrides: Partial<SupportMessage> = {}): SupportMessage {
  return {
    messageId: '1',
    sender: 'admin',
    body: 'ご連絡ありがとうございます。確認しています。',
    createdAtEpochMs: 1_000,
    ...overrides,
  };
}

function ticket(overrides: Partial<SupportTicketAdminSummary> = {}): SupportTicketAdminSummary {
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

class FakeSupportAdminTransport implements SupportAdminTransport {
  listImpl: (token: string, query: SupportAdminListQuery) => Promise<readonly SupportTicketAdminSummary[]> =
    async () => [ticket()];
  updateImpl: (
    token: string,
    input: SupportAdminStatusUpdate,
  ) => Promise<{ ticketId: string; status: SupportTicketStatus }> = async (_token, input) => ({
    ticketId: input.ticketId,
    status: input.status,
  });
  listMessagesImpl: (token: string, ticketId: string) => Promise<readonly SupportMessage[]> =
    async () => [message()];
  replyImpl: (token: string, input: SupportAdminReplyInput) => Promise<SupportMessage> =
    async (_token, input) => message({ body: input.body });
  listCalls: Array<{ token: string; query: SupportAdminListQuery }> = [];
  updateCalls: Array<{ token: string; input: SupportAdminStatusUpdate }> = [];
  listMessagesCalls: Array<{ token: string; ticketId: string }> = [];
  replyCalls: Array<{ token: string; input: SupportAdminReplyInput }> = [];

  listTickets(token: string, query: SupportAdminListQuery) {
    this.listCalls.push({ token, query });
    return this.listImpl(token, query);
  }
  updateStatus(token: string, input: SupportAdminStatusUpdate) {
    this.updateCalls.push({ token, input });
    return this.updateImpl(token, input);
  }
  listMessages(token: string, ticketId: string) {
    this.listMessagesCalls.push({ token, ticketId });
    return this.listMessagesImpl(token, ticketId);
  }
  reply(token: string, input: SupportAdminReplyInput) {
    this.replyCalls.push({ token, input });
    return this.replyImpl(token, input);
  }
}

/**
 * ボタンのテキストをJSON.stringify(node.props.children)で見る既存の`supportForm.test.tsx`と同じ手法は、
 * ネストしたspanの子を持つボタン(このページのチケット一覧行)だとcircular構造でJSON化に失敗するため、
 * 描画済みインスタンスツリー(node.children、循環参照を持たない)を再帰的に辿るテキスト抽出に置き換える。
 */
function textOf(node: { children: readonly (string | { children: unknown })[] }): string {
  return node.children
    .map((child) => (typeof child === 'string' ? child : textOf(child as never)))
    .join('');
}

function button(renderer: ReactTestRenderer, text: string) {
  const found = renderer.root.findAll(
    (node) => node.type === 'button' && textOf(node).includes(text),
  );
  if (found.length === 0) throw new Error(`button "${text}" not found`);
  return found[0]!;
}

function findByText(renderer: ReactTestRenderer, text: string) {
  return renderer.root.findAll((node) =>
    typeof node.type === 'string' && node.children.some((child) => typeof child === 'string' && child.includes(text)),
  );
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function typeToken(renderer: ReactTestRenderer, value: string) {
  const input = renderer.root.findByProps({ type: 'password' });
  act(() => { input.props.onChange({ target: { value } }); });
}

describe('OLG-406 残り: SupportAdminQueue', () => {
  let renderer: ReactTestRenderer | null = null;

  afterEach(() => {
    act(() => { renderer?.unmount(); });
    renderer = null;
  });

  it('tokenを入力するまで一覧を取得しない(接続するボタンが無効)', async () => {
    const transport = new FakeSupportAdminTransport();
    act(() => {
      renderer = create(<SupportAdminQueue transport={transport} onExit={() => undefined} />);
    });
    expect(button(renderer!, '接続する').props.disabled).toBe(true);
    expect(transport.listCalls).toHaveLength(0);

    typeToken(renderer!, 'my-secret-token');
    expect(button(renderer!, '接続する').props.disabled).toBe(false);
  });

  it('接続するとtokenを付けて一覧を取得し、チケットを表示する', async () => {
    const transport = new FakeSupportAdminTransport();
    act(() => {
      renderer = create(<SupportAdminQueue transport={transport} onExit={() => undefined} />);
    });
    typeToken(renderer!, 'my-secret-token');
    act(() => { button(renderer!, '接続する').props.onClick(); });
    await flush();

    expect(transport.listCalls).toHaveLength(1);
    expect(transport.listCalls[0]).toEqual({
      token: 'my-secret-token',
      query: { status: null, before: null, limit: null },
    });
    expect(findByText(renderer!, 'SUP-20260812-000001')).toHaveLength(1);
    expect(findByText(renderer!, '対戦中にカードが引けません')).toHaveLength(1);
  });

  it('状態フィルタのチップを押すと、そのstatusで一覧を取得し直す', async () => {
    const transport = new FakeSupportAdminTransport();
    act(() => {
      renderer = create(<SupportAdminQueue transport={transport} onExit={() => undefined} />);
    });
    typeToken(renderer!, 'my-secret-token');
    act(() => { button(renderer!, '接続する').props.onClick(); });
    await flush();

    act(() => { button(renderer!, '未対応').props.onClick(); });
    await flush();

    expect(transport.listCalls).toHaveLength(2);
    expect(transport.listCalls[1]?.query.status).toBe('open');
  });

  it('チケットを開いて状態を変えて保存すると、そのチケットの表示状態が更新される', async () => {
    const transport = new FakeSupportAdminTransport();
    act(() => {
      renderer = create(<SupportAdminQueue transport={transport} onExit={() => undefined} />);
    });
    typeToken(renderer!, 'my-secret-token');
    act(() => { button(renderer!, '接続する').props.onClick(); });
    await flush();

    act(() => { button(renderer!, 'SUP-20260812-000001').props.onClick(); });
    const select = renderer!.root.findByType('select');
    act(() => { select.props.onChange({ target: { value: 'in_progress' } }); });
    act(() => { button(renderer!, 'この状態で保存').props.onClick(); });
    await flush();

    expect(transport.updateCalls).toHaveLength(1);
    expect(transport.updateCalls[0]?.input).toEqual({
      ticketId: ticket().ticketId,
      status: 'in_progress',
      note: null,
    });
    const badge = renderer!.root.findAll(
      (node) => typeof node.props.className === 'string' && node.props.className.includes('support-admin-status-badge'),
    );
    expect(badge).toHaveLength(1);
    expect(badge[0]?.props.className).toContain('status-in_progress');
  });

  it('token不正エラーが返るとtokenを消し、再入力画面へ戻す', async () => {
    const transport = new FakeSupportAdminTransport();
    transport.listImpl = async () => { throw new SupportAdminTransportError('SUPPORT_TICKET_ADMIN_TOKEN_INVALID', 403); };
    act(() => {
      renderer = create(<SupportAdminQueue transport={transport} onExit={() => undefined} />);
    });
    typeToken(renderer!, 'bad-token');
    act(() => { button(renderer!, '接続する').props.onClick(); });
    await flush();

    expect(() => renderer!.root.findByProps({ type: 'password' })).not.toThrow();
    expect(findByText(renderer!, 'tokenが正しくありません。入力し直してください。')).toHaveLength(1);
  });

  it('チケットを開くと返信スレッドを取得して表示する', async () => {
    const transport = new FakeSupportAdminTransport();
    act(() => {
      renderer = create(<SupportAdminQueue transport={transport} onExit={() => undefined} />);
    });
    typeToken(renderer!, 'my-secret-token');
    act(() => { button(renderer!, '接続する').props.onClick(); });
    await flush();

    act(() => { button(renderer!, 'SUP-20260812-000001').props.onClick(); });
    await flush();

    expect(transport.listMessagesCalls).toHaveLength(1);
    expect(transport.listMessagesCalls[0]).toEqual({ token: 'my-secret-token', ticketId: ticket().ticketId });
    expect(findByText(renderer!, 'ご連絡ありがとうございます。確認しています。')).toHaveLength(1);
  });

  it('返信欄に入力して送信すると、その返信がスレッドへ追加される', async () => {
    const transport = new FakeSupportAdminTransport();
    act(() => {
      renderer = create(<SupportAdminQueue transport={transport} onExit={() => undefined} />);
    });
    typeToken(renderer!, 'my-secret-token');
    act(() => { button(renderer!, '接続する').props.onClick(); });
    await flush();

    act(() => { button(renderer!, 'SUP-20260812-000001').props.onClick(); });
    await flush();

    expect(button(renderer!, '返信する').props.disabled).toBe(true);

    const textareas = renderer!.root.findAllByType('textarea');
    const replyTextarea = textareas[textareas.length - 1]!;
    act(() => { replyTextarea.props.onChange({ target: { value: 'ご確認します' } }); });
    expect(button(renderer!, '返信する').props.disabled).toBe(false);

    act(() => { button(renderer!, '返信する').props.onClick(); });
    await flush();

    expect(transport.replyCalls).toHaveLength(1);
    expect(transport.replyCalls[0]?.input).toEqual({ ticketId: ticket().ticketId, body: 'ご確認します' });
    expect(findByText(renderer!, 'ご確認します')).toHaveLength(1);
  });
});
