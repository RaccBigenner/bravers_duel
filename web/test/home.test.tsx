import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it } from 'vitest';
import { Home } from '../src/pages/Home';

function noop() {}

// react-test-rendererのTestInstance#children（描画済みの子）を辿ってテキストを集める。
// props.childrenをJSON.stringifyすると要素の_ownerが循環参照でthrowするため使わない。
function textOf(node: unknown): string {
  if (typeof node === 'string') return node;
  const withChildren = node as { children?: unknown[] } | null;
  if (!withChildren?.children) return '';
  return withChildren.children.map(textOf).join('');
}

function button(renderer: ReactTestRenderer, text: string) {
  const found = renderer.root.findAll((node) => node.type === 'button' && textOf(node).includes(text));
  if (found.length === 0) throw new Error(`button "${text}" not found`);
  return found[0]!;
}

describe('OLG-407: Home disabledFeatures', () => {
  let renderer: ReactTestRenderer | null = null;

  afterEach(() => {
    act(() => { renderer?.unmount(); });
    renderer = null;
  });

  it('disabledFeatures未指定では全ボタンが有効', () => {
    act(() => {
      renderer = create(
        <Home
          onBattle={noop}
          onGallery={noop}
          onRoomLobby={noop}
          onDuelSpace={noop}
          onQuickMatch={noop}
          onSupport={noop}
        />,
      );
    });
    for (const label of ['デュエルスペース', 'クイック対戦', '友達と対戦']) {
      expect(button(renderer!, label).props.disabled).toBeFalsy();
    }
  });

  it('disabledFeaturesに含まれるボタンだけを無効化し、注記を差し替える', () => {
    act(() => {
      renderer = create(
        <Home
          onBattle={noop}
          onGallery={noop}
          onRoomLobby={noop}
          onDuelSpace={noop}
          onQuickMatch={noop}
          onSupport={noop}
          disabledFeatures={['quickMatch']}
        />,
      );
    });
    expect(button(renderer!, 'デュエルスペース').props.disabled).toBeFalsy();
    const quickMatchButton = button(renderer!, 'クイック対戦');
    expect(quickMatchButton.props.disabled).toBe(true);
    expect(textOf(quickMatchButton)).toContain('現在停止中');
    expect(button(renderer!, '友達と対戦').props.disabled).toBeFalsy();
  });
});
