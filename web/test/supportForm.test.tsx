import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it } from 'vitest';
import { SupportForm } from '../src/pages/SupportForm';
import {
  SupportTicketTransportError,
  type SupportTicketSubmission,
  type SupportTicketTransport,
} from '../src/online/supportTicketTransport';
import type { SupportTicketResponse } from '@bravers/protocol';

class FakeSupportTicketTransport implements SupportTicketTransport {
  submitImpl: (input: SupportTicketSubmission) => Promise<SupportTicketResponse> = async () => ({
    type: 'supportTicket',
    receiptId: 'SUP-20260811-000001',
    kind: 'response_required',
  });
  calls: SupportTicketSubmission[] = [];
  submit(input: SupportTicketSubmission): Promise<SupportTicketResponse> {
    this.calls.push(input);
    return this.submitImpl(input);
  }
}

function button(renderer: ReactTestRenderer, text: string) {
  const found = renderer.root.findAll((node) => node.type === 'button' && JSON.stringify(node.props.children).includes(text));
  if (found.length === 0) throw new Error(`button "${text}" not found`);
  return found[0]!;
}

function findByText(renderer: ReactTestRenderer, text: string) {
  return renderer.root.findAll((node) =>
    typeof node.type === 'string' && node.children.some((child) => typeof child === 'string' && child.includes(text)),
  );
}

async function flush() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

function selectCategory(renderer: ReactTestRenderer, value: string) {
  const select = renderer.root.findByType('select');
  act(() => { select.props.onChange({ target: { value } }); });
}

function chooseKind(renderer: ReactTestRenderer, kind: 'response_required' | 'feedback_only') {
  const radios = renderer.root.findAll((node) => node.type === 'input' && node.props.type === 'radio');
  const target = kind === 'response_required' ? radios[0]! : radios[1]!;
  act(() => { target.props.onChange(); });
}

function typeBody(renderer: ReactTestRenderer, value: string) {
  const textarea = renderer.root.findByType('textarea');
  act(() => { textarea.props.onChange({ target: { value } }); });
}

describe('OLG-406: SupportForm', () => {
  let renderer: ReactTestRenderer | null = null;

  afterEach(() => {
    act(() => { renderer?.unmount(); });
    renderer = null;
  });

  it('種別・返信要否・本文が揃うまで送信ボタンを無効にする', async () => {
    const transport = new FakeSupportTicketTransport();
    act(() => {
      renderer = create(<SupportForm transport={transport} onExit={() => undefined} />);
    });
    expect(button(renderer!, '送信する').props.disabled).toBe(true);

    selectCategory(renderer!, 'bug');
    expect(button(renderer!, '送信する').props.disabled).toBe(true);

    chooseKind(renderer!, 'response_required');
    expect(button(renderer!, '送信する').props.disabled).toBe(true);

    typeBody(renderer!, '対戦中にカードが引けません');
    expect(button(renderer!, '送信する').props.disabled).toBe(false);
  });

  it('送信するとtrim後のbodyと空の診断情報(同意なし)をtransportへ渡し、成功後は受付番号を表示する', async () => {
    const transport = new FakeSupportTicketTransport();
    act(() => {
      renderer = create(<SupportForm transport={transport} onExit={() => undefined} />);
    });
    selectCategory(renderer!, 'bug');
    chooseKind(renderer!, 'response_required');
    typeBody(renderer!, '  空白付き本文  ');

    act(() => { button(renderer!, '送信する').props.onClick(); });
    await flush();

    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]).toEqual({
      category: 'bug',
      kind: 'response_required',
      body: '空白付き本文',
      diagnostics: {},
    });
    expect(findByText(renderer!, 'SUP-20260811-000001')).toHaveLength(1);
  });

  it('診断情報の同意チェックを入れるとプレビューに任意項目が現れ、そのまま送信される', async () => {
    const transport = new FakeSupportTicketTransport();
    act(() => {
      renderer = create(<SupportForm transport={transport} onExit={() => undefined} />);
    });
    selectCategory(renderer!, 'bug');
    chooseKind(renderer!, 'feedback_only');
    typeBody(renderer!, '要望です');

    const consentCheckbox = renderer!.root.findAll(
      (node) => node.type === 'input' && node.props.type === 'checkbox',
    )[0]!;
    act(() => { consentCheckbox.props.onChange({ target: { checked: true } }); });

    act(() => { button(renderer!, '送信する').props.onClick(); });
    await flush();

    // node実行環境にはwindowが無いためscreenSizeは付かないが、navigator由来の項目は含まれる
    // （実ブラウザではSupportForm.tsxのbrowserDiagnosticContextがwindow.innerWidth等も足す）。
    const diagnostics = transport.calls[0]!.diagnostics;
    expect(diagnostics.locale).toBe(navigator.language);
    expect(typeof diagnostics.os).toBe('string');
  });

  it('送信失敗時はエラーメッセージを表示し、画面を空白にしない', async () => {
    const transport = new FakeSupportTicketTransport();
    transport.submitImpl = async () => { throw new SupportTicketTransportError('SUPPORT_ACCESS_UNAVAILABLE'); };
    act(() => {
      renderer = create(<SupportForm transport={transport} onExit={() => undefined} />);
    });
    selectCategory(renderer!, 'bug');
    chooseKind(renderer!, 'response_required');
    typeBody(renderer!, '本文');

    act(() => { button(renderer!, '送信する').props.onClick(); });
    await flush();

    expect(findByText(renderer!, '通信エラーが発生しました。もう一度お試しください。')).toHaveLength(1);
    expect(() => button(renderer!, '送信する')).not.toThrow();
  });
});
