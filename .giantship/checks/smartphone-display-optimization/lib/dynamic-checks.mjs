// 実ブラウザ(playwright/chromium)で「実測」する検査本体。
// どの関数も { pass: boolean, findings: string[] } を返す。findings は不合格の具体例
// (要素名・数値)を人間が読めるように詰めたもの。1件でもfindingsがあればpass:falseにすること。

export const REQUIRED_WIDTHS = [375, 390, 414, 428, 430];
export const MIN_FONT_PX = 12;
export const MIN_TAP_PX = 44;

/** 契約: 375〜430pxでレイアウト崩れ0件。
 * 「崩れ」= ページ全体が横スクロールを要求する状態、と定義する
 * (個別ウィジェット内の意図した横スクロール領域は対象外。ページ全体のscrollWidthだけを見る)。 */
export async function checkNoHorizontalOverflow(page, widths = REQUIRED_WIDTHS) {
  const findings = [];
  for (const width of widths) {
    await page.setViewportSize({ width, height: 844 });
    await page.waitForTimeout(120);
    const { scrollWidth, innerWidth } = await page.evaluate(() => ({
      scrollWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
      innerWidth: window.innerWidth,
    }));
    if (scrollWidth > innerWidth + 1) {
      findings.push(`幅${width}pxで横スクロールが発生 (scrollWidth=${scrollWidth}px > ${innerWidth}px)`);
    }
  }
  return { pass: findings.length === 0, findings };
}

/** 契約: 文字サイズ12px以上 / タップ領域44×44px以上 の実測(375px幅で行う)。 */
export async function checkFontAndTapTargets(page, width = 375) {
  await page.setViewportSize({ width, height: 844 });
  await page.waitForTimeout(120);
  const result = await page.evaluate(
    ({ minFont, minTap }) => {
      const fontFindings = [];
      const tapFindings = [];

      function isVisible(el) {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const style = getComputedStyle(el);
        if (style.visibility === 'hidden' || style.display === 'none') return false;
        if (parseFloat(style.opacity || '1') === 0) return false;
        return true;
      }

      // 文字サイズ: 直接のテキストノードを持つ要素だけを見る(親要素の重複カウントを避ける)
      const all = document.body.querySelectorAll('*');
      for (const el of all) {
        const hasOwnText = Array.from(el.childNodes).some(
          (n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim().length > 0,
        );
        if (!hasOwnText) continue;
        if (!isVisible(el)) continue;
        const fontSize = parseFloat(getComputedStyle(el).fontSize);
        if (fontSize < minFont) {
          const label = el.textContent.trim().slice(0, 20);
          fontFindings.push(`<${el.tagName.toLowerCase()} class="${el.className}"> "${label}" = ${fontSize}px`);
        }
      }

      // タップ領域: 操作対象になりうる要素
      const tappable = document.body.querySelectorAll(
        'button, a[href], [role="button"], input:not([type="hidden"]), select, textarea',
      );
      for (const el of tappable) {
        if (el.disabled) continue;
        if (!isVisible(el)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < minTap - 0.5 || rect.height < minTap - 0.5) {
          const label = (el.textContent || el.value || el.placeholder || '').trim().slice(0, 20);
          tapFindings.push(
            `<${el.tagName.toLowerCase()} class="${el.className}"> "${label}" = ${Math.round(rect.width)}x${Math.round(rect.height)}px`,
          );
        }
      }

      return { fontFindings, tapFindings };
    },
    { minFont: MIN_FONT_PX, minTap: MIN_TAP_PX },
  );

  return {
    font: { pass: result.fontFindings.length === 0, findings: result.fontFindings },
    tap: { pass: result.tapFindings.length === 0, findings: result.tapFindings },
  };
}

/** 契約: ノッチ/ホームバーのセーフエリア対応 (safe-area-inset-* を全画面に適用する)。
 *
 * getComputedStyle()はenv()を解決済みの値にしてしまう(デスクトップchromiumでは0)ため、
 * 「実際に効いているか」ではなく「そのCSSルールがenv(safe-area-inset-*)を使って
 * 画面ルート要素(またはその祖先)のpadding/marginを指定しているか」をCSSOM上の
 * 生の値(authored value)で見る。この方式は本プロジェクトの既存テスト
 * (web/test/onlineRecovery.test.tsx が online.css の文字列にenv(...)が含まれるかを
 * 確認している)と同じ考え方。
 *
 * top/bottom (縦持ち時に必ず必要) は必須。left/right は横持ち案内オーバーレイ側で
 * 別途見るため、ここでは「あれば加点」程度の参考情報として返す。
 */
export async function checkSafeArea(page) {
  const result = await page.evaluate(() => {
    /** @type {CSSStyleRule[]} */
    const rules = [];
    for (const sheet of document.styleSheets) {
      let cssRules;
      try {
        cssRules = sheet.cssRules;
      } catch {
        continue;
      }
      if (!cssRules) continue;
      const collect = (list) => {
        for (const rule of list) {
          if (rule.style) rules.push(rule);
          if (rule.cssRules) collect(rule.cssRules);
        }
      };
      collect(cssRules);
    }

    const root = document.querySelector('#root');
    const topEl = root && root.firstElementChild;
    if (!topEl) return { ok: false, reason: '#root の直下に要素が見つからない', covered: {} };

    const sides = ['top', 'right', 'bottom', 'left'];
    const covered = { top: false, right: false, bottom: false, left: false };

    // 対象は「祖先(html/bodyでの全画面共通指定もOK)」+「topElから浅い子孫
    // (外側の全画面div + 内側のセーフパディング済みラッパー、という一般的な二重構造もOK)」。
    // 深追いすると無関係な子要素まで拾ってしまうので、子孫側は深さ4・件数80までに制限する。
    const chain = [];
    for (let el = topEl; el; el = el.parentElement) chain.push(el);

    let frontier = [topEl];
    for (let depth = 0; depth < 4 && chain.length < 80; depth++) {
      const next = [];
      for (const el of frontier) {
        for (const child of el.children) {
          if (chain.length >= 80) break;
          chain.push(child);
          next.push(child);
        }
      }
      frontier = next;
    }

    for (const node of chain) {
      for (const rule of rules) {
        let matches = false;
        try {
          matches = node.matches(rule.selectorText);
        } catch {
          matches = false;
        }
        if (!matches) continue;
        for (const side of sides) {
          if (covered[side]) continue;
          const specific = rule.style.getPropertyValue(`padding-${side}`);
          const shorthand = rule.style.getPropertyValue('padding');
          const specificM = rule.style.getPropertyValue(`margin-${side}`);
          const shorthandM = rule.style.getPropertyValue('margin');
          const needle = `env(safe-area-inset-${side}`;
          if (
            (specific && specific.includes(needle)) ||
            (shorthand && shorthand.includes(needle)) ||
            (specificM && specificM.includes(needle)) ||
            (shorthandM && shorthandM.includes(needle))
          ) {
            covered[side] = true;
          }
        }
      }
    }
    return { ok: true, rootClass: topEl.className, covered };
  });

  if (!result.ok) {
    return { pass: false, findings: [result.reason] };
  }
  const findings = [];
  if (!result.covered.top) findings.push(`safe-area-inset-top が適用されていない (ルート要素: .${result.rootClass})`);
  if (!result.covered.bottom) findings.push(`safe-area-inset-bottom が適用されていない (ルート要素: .${result.rootClass})`);
  return { pass: findings.length === 0, findings, covered: result.covered };
}

/** 契約: PC/タブレットでは常にスマホ幅の枠を中央表示し、外側は余白とする。
 * デスクトップ幅(1280px)で、幅375〜430pxに収まり左右がほぼ対称に空いている
 * 要素が#root配下に見つかることを要求する。 */
export async function checkDesktopFrame(page) {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.waitForTimeout(120);
  const result = await page.evaluate(() => {
    const innerWidth = window.innerWidth;
    const candidates = document.querySelectorAll('#root, #root *');
    let best = null;
    for (const el of candidates) {
      const rect = el.getBoundingClientRect();
      if (rect.width < 300 || rect.width > 460) continue; // スマホ幅の枠らしいサイズだけ見る
      if (rect.height < 300) continue; // 全画面の枠であるはず
      const leftGap = rect.left;
      const rightGap = innerWidth - rect.right;
      const gapDiff = Math.abs(leftGap - rightGap);
      const centered = gapDiff <= Math.max(12, rect.width * 0.03);
      if (centered) {
        best = { width: Math.round(rect.width), leftGap: Math.round(leftGap), rightGap: Math.round(rightGap) };
        break;
      }
    }
    return { innerWidth, best };
  });

  if (!result.best) {
    return {
      pass: false,
      findings: [
        `デスクトップ幅(${result.innerWidth}px)で、中央寄せされたスマホ幅(375〜430px)の枠が見つからない(コンテンツが画面いっぱいに広がっている可能性)`,
      ],
    };
  }
  return { pass: true, findings: [] };
}

/** 契約: 横持ちは案内表示のみ。縦持ちが正式サポート。
 * 横向き(width>height)にした時、案内らしい表示が出て、かつ元の画面内容が
 * (裏で状態を保つため)DOMから消えていないことを要求する。 */
export async function checkLandscapeGuidance(page) {
  const before = await page.evaluate(() => document.querySelector('#root')?.firstElementChild?.outerHTML.length ?? 0);

  await page.setViewportSize({ width: 844, height: 390 }); // 主要スマホの横持ち相当
  await page.waitForTimeout(150);

  const result = await page.evaluate(() => {
    const GUIDE_WORDS = ['回転', '縦向き', '縦持ち', '横向きは', '端末を縦', 'Rotate', 'portrait'];
    const bodyText = document.body.innerText || '';
    const hasGuideText = GUIDE_WORDS.some((w) => bodyText.includes(w));

    // 画面の大部分を覆う要素(案内オーバーレイらしきもの)があるか
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let hasOverlay = false;
    for (const el of document.body.querySelectorAll('*')) {
      const style = getComputedStyle(el);
      if (style.position !== 'fixed' && style.position !== 'absolute') continue;
      const rect = el.getBoundingClientRect();
      const coverage = (rect.width * rect.height) / (vw * vh);
      if (coverage >= 0.7) {
        hasOverlay = true;
        break;
      }
    }

    const rootChildLen = document.querySelector('#root')?.firstElementChild?.outerHTML.length ?? 0;

    return { hasGuideText, hasOverlay, rootChildLen };
  });

  const findings = [];
  if (!result.hasGuideText || !result.hasOverlay) {
    findings.push('横持ち時に「縦に戻してください」等の案内オーバーレイが見つからない');
  }
  if (result.rootChildLen === 0 || result.rootChildLen < before * 0.5) {
    findings.push('横持ちに切り替えた際、元の画面がDOMから消えている(=状態/タイマーが裏で維持できない実装になっている疑い)');
  }
  return { pass: findings.length === 0, findings };
}
