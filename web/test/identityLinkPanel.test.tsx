import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it } from 'vitest';
import { IdentityLinkPanel } from '../src/online/IdentityLinkPanel';
import { IdentityLinkTransportError, type IdentityLinkTransport } from '../src/online/identityLinkTransport';
import type { IdentityLinkCallbackStatus } from '../src/online/identityLinkCallback';

const NONE: IdentityLinkCallbackStatus = { kind: 'none' };

class FakeIdentityLinkTransport implements IdentityLinkTransport {
  startImpl: (provider: 'google' | 'line') => Promise<{ redirectUrl: string }> = async () => ({
    redirectUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  });
  calls: Array<'google' | 'line'> = [];
  start(provider: 'google' | 'line') {
    this.calls.push(provider);
    return this.startImpl(provider);
  }
}

function findByText(renderer: ReactTestRenderer, text: string) {
  return renderer.root.findAll((node) =>
    typeof node.type === 'string' &&
    node.children.some((child) => typeof child === 'string' && child.includes(text)),
  );
}

function button(renderer: ReactTestRenderer, text: string) {
  const found = renderer.root.findAll(
    (node) => node.type === 'button' && JSON.stringify(node.props.children).includes(text),
  );
  if (found.length === 0) throw new Error(`button "${text}" not found`);
  return found[0]!;
}

async function flush() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

describe('OLG-112: IdentityLinkPanel', () => {
  let renderer: ReactTestRenderer | null = null;

  afterEach(() => {
    act(() => { renderer?.unmount(); });
    renderer = null;
  });

  it('LINE主・Google副の連携ボタンを表示する', () => {
    const transport = new FakeIdentityLinkTransport();
    act(() => {
      renderer = create(<IdentityLinkPanel locale="ja-JP" status={NONE} transport={transport} />);
    });
    expect(() => button(renderer!, 'LINEで連携する')).not.toThrow();
    expect(() => button(renderer!, 'Googleで連携する')).not.toThrow();
  });

  it('ボタン押下でtransport.startを呼び、成功したらnavigateへredirectUrlを渡す', async () => {
    const transport = new FakeIdentityLinkTransport();
    const navigated: string[] = [];
    act(() => {
      renderer = create(
        <IdentityLinkPanel
          locale="ja-JP"
          status={NONE}
          transport={transport}
          navigate={(url) => navigated.push(url)}
        />,
      );
    });
    act(() => { button(renderer!, 'LINEで連携する').props.onClick(); });
    await flush();
    expect(transport.calls).toEqual(['line']);
    expect(navigated).toEqual(['https://accounts.google.com/o/oauth2/v2/auth']);
  });

  it('押下中は両ボタンを無効化し「連携先へ移動しています…」を出す', async () => {
    const transport = new FakeIdentityLinkTransport();
    const deferred = { resolve: () => {} };
    transport.startImpl = () =>
      new Promise((resolve) => {
        deferred.resolve = () => resolve({ redirectUrl: 'https://accounts.google.com/o/oauth2/v2/auth' });
      });
    act(() => {
      renderer = create(<IdentityLinkPanel locale="ja-JP" status={NONE} transport={transport} navigate={() => {}} />);
    });
    act(() => { button(renderer!, 'LINEで連携する').props.onClick(); });
    await flush();
    expect(findByText(renderer!, '連携先へ移動しています…')).toHaveLength(1);
    expect(button(renderer!, 'Googleで連携する').props.disabled).toBe(true);
    deferred.resolve();
    await flush();
  });

  it('start失敗時はcodeに応じた文言を表示する（PROVIDER_ALREADY_LINKED）', async () => {
    const transport = new FakeIdentityLinkTransport();
    transport.startImpl = async () => {
      throw new IdentityLinkTransportError('PROVIDER_ALREADY_LINKED', 409);
    };
    act(() => {
      renderer = create(<IdentityLinkPanel locale="ja-JP" status={NONE} transport={transport} navigate={() => {}} />);
    });
    act(() => { button(renderer!, 'Googleで連携する').props.onClick(); });
    await flush();
    expect(
      findByText(renderer!, 'このアカウントは既に連携済み、または別のアカウントで使われています。'),
    ).toHaveLength(1);
  });

  it('start失敗時、未知のエラーもfail closedで文言を出す（握りつぶさない）', async () => {
    const transport = new FakeIdentityLinkTransport();
    transport.startImpl = async () => { throw new Error('boom'); };
    act(() => {
      renderer = create(<IdentityLinkPanel locale="ja-JP" status={NONE} transport={transport} navigate={() => {}} />);
    });
    act(() => { button(renderer!, 'LINEで連携する').props.onClick(); });
    await flush();
    expect(findByText(renderer!, '連携処理に失敗しました。もう一度お試しください。')).toHaveLength(1);
  });

  it('callback成功(status.kind=success)なら成功文言を表示する', () => {
    const transport = new FakeIdentityLinkTransport();
    act(() => {
      renderer = create(
        <IdentityLinkPanel locale="ja-JP" status={{ kind: 'success', provider: 'line' }} transport={transport} />,
      );
    });
    expect(findByText(renderer!, '連携が完了しました。アカウントが保護されました。')).toHaveLength(1);
  });

  it('callback失敗(status.kind=error)ならcodeに応じた文言を表示する', () => {
    const transport = new FakeIdentityLinkTransport();
    act(() => {
      renderer = create(
        <IdentityLinkPanel
          locale="ja-JP"
          status={{ kind: 'error', provider: 'google', code: 'PROVIDER_DENIED' }}
          transport={transport}
        />,
      );
    });
    expect(findByText(renderer!, '連携がキャンセルされました。もう一度お試しください。')).toHaveLength(1);
  });

  it('英語localeでもボタン・文言が空でない', () => {
    const transport = new FakeIdentityLinkTransport();
    act(() => {
      renderer = create(
        <IdentityLinkPanel
          locale="en"
          status={{ kind: 'error', provider: 'google', code: 'UNKNOWN' }}
          transport={transport}
        />,
      );
    });
    expect(() => button(renderer!, 'Link with LINE')).not.toThrow();
    expect(() => button(renderer!, 'Link with Google')).not.toThrow();
  });
});
