import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountLink } from '../src/pages/AccountLink';
import {
  IdentityLinkTransportError,
  type IdentityLinkProvider,
  type IdentityLinkTransport,
} from '../src/online/identityLinkTransport';

class FakeIdentityLinkTransport implements IdentityLinkTransport {
  startImpl: (provider: IdentityLinkProvider) => Promise<{ redirectUrl: string }> = async (provider) => ({
    redirectUrl: `https://example.invalid/${provider}/authorize`,
  });
  calls: IdentityLinkProvider[] = [];
  start(provider: IdentityLinkProvider): Promise<{ redirectUrl: string }> {
    this.calls.push(provider);
    return this.startImpl(provider);
  }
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

describe('OLG-112: AccountLink', () => {
  let renderer: ReactTestRenderer | null = null;

  afterEach(() => {
    act(() => { renderer?.unmount(); });
    renderer = null;
  });

  it('LINEボタンを押すとstart(line)を呼び、返ってきたredirectUrlへnavigateする', async () => {
    const transport = new FakeIdentityLinkTransport();
    const navigated: string[] = [];
    act(() => {
      renderer = create(
        <AccountLink transport={transport} onBack={() => undefined} navigate={(url) => navigated.push(url)} />,
      );
    });
    act(() => { button(renderer!, 'LINEで連携する').props.onClick(); });
    await flush();
    expect(transport.calls).toEqual(['line']);
    expect(navigated).toEqual(['https://example.invalid/line/authorize']);
  });

  it('Googleボタンを押すとstart(google)を呼ぶ（LINE主・Google副でsecondaryスタイル）', async () => {
    const transport = new FakeIdentityLinkTransport();
    const navigated: string[] = [];
    act(() => {
      renderer = create(
        <AccountLink transport={transport} onBack={() => undefined} navigate={(url) => navigated.push(url)} />,
      );
    });
    expect(button(renderer!, 'Googleで連携する').props.className).toContain('secondary');
    expect(button(renderer!, 'LINEで連携する').props.className).toContain('primary');

    act(() => { button(renderer!, 'Googleで連携する').props.onClick(); });
    await flush();
    expect(transport.calls).toEqual(['google']);
    expect(navigated).toEqual(['https://example.invalid/google/authorize']);
  });

  it('接続中は両方のボタンを無効化し、二重送信させない', async () => {
    const transport = new FakeIdentityLinkTransport();
    let resolveStart: (() => void) | null = null;
    transport.startImpl = () =>
      new Promise((resolve) => {
        resolveStart = () => resolve({ redirectUrl: 'https://example.invalid/line/authorize' });
      });
    act(() => {
      renderer = create(<AccountLink transport={transport} onBack={() => undefined} navigate={() => undefined} />);
    });
    act(() => { button(renderer!, 'LINEで連携する').props.onClick(); });
    act(() => { button(renderer!, '接続中').props.onClick(); }); // 2回目は無視される
    await flush();
    expect(transport.calls).toEqual(['line']);
    expect(button(renderer!, 'Googleで連携する').props.disabled).toBe(true);

    act(() => { resolveStart?.(); });
    await flush();
  });

  it('失敗したら再度押せる状態に戻し、エラー文言を表示する', async () => {
    const transport = new FakeIdentityLinkTransport();
    transport.startImpl = async () => {
      throw new IdentityLinkTransportError('PROVIDER_ALREADY_LINKED', 409);
    };
    act(() => {
      renderer = create(<AccountLink transport={transport} onBack={() => undefined} navigate={() => undefined} />);
    });
    act(() => { button(renderer!, 'LINEで連携する').props.onClick(); });
    await flush();
    expect(button(renderer!, 'LINEで連携する').props.disabled).toBe(false);
    const alerts = renderer!.root.findAll((node) => node.props.role === 'alert');
    expect(alerts).toHaveLength(1);
    expect(JSON.stringify(alerts[0]!.props.children)).toContain('すでに連携済み');
  });
});
