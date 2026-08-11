// ブラウザを起動しない検査(ファイル走査だけ)。npm installすら不要で常に実行できるので、
// dynamic-checks.mjs より先に走らせて、最低限これだけは常に結果が出るようにしている。

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';

const TEXT_EXT = new Set(['.md', '.tsx', '.ts', '.html']);
const IMG_EXT = new Set(['.png', '.jpg', '.jpeg']);

function walk(dir, exts, out = [], skip = new Set(['node_modules', '.git', 'dist', 'card_images'])) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (skip.has(entry.name)) continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(p, exts, out, skip);
    } else if (exts.has(extname(entry.name).toLowerCase())) {
      out.push(p);
    }
  }
  return out;
}

/** 契約: 375px未満/430px超は保証対象外である旨をユーザー向けにも明記する。
 * docs/ 配下と web/src 配下(アプリ内表示)のどこかに、375と430の両方の数字と
 * 「対象外」系の語が近接して書かれていることを要求する。実装場所は指定しない
 * (docsのFAQでもアプリ内注記でもよい)。 */
export function checkOutOfRangeWidthDocumented(repoRoot) {
  const files = [...walk(join(repoRoot, 'docs'), TEXT_EXT), ...walk(join(repoRoot, 'web', 'src'), TEXT_EXT)];
  const EXCLUSION_WORDS = ['対象外', '保証対象外', '非対応', 'サポート対象外'];
  for (const file of files) {
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (!text.includes('375') || !text.includes('430')) continue;
    for (const word of EXCLUSION_WORDS) {
      const idx375 = text.indexOf('375');
      const idxWord = text.indexOf(word);
      if (idxWord === -1) continue;
      // 375と430両方がその近辺(600文字以内)にあるかをざっくり見る
      if (Math.abs(idxWord - idx375) <= 600) {
        return { pass: true, findings: [], evidence: file };
      }
    }
  }
  return {
    pass: false,
    findings: [
      '375px未満/430px超が保証対象外であることを明記した文書(docs配下、またはアプリ内表示)が見つからない',
    ],
  };
}

function pngWidth(buf) {
  // PNG: シグネチャ8byte + IHDRチャンク(長さ4+"IHDR"4+width4+height4...)
  if (buf.length < 24) return null;
  const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (!isPng) return null;
  return buf.readUInt32BE(16);
}

/** 契約: チェック依頼のスクショはChrome DevToolsモバイルエミュレーション(375px幅)で撮る。
 * screenshots/ 配下に、このcheck向けの証跡(ファイル名にsmartphone/mobile/375等を含む)が
 * あり、PNGなら実測幅が375〜430pxの範囲に収まっていることを確認する。 */
export function checkScreenshotEvidence(repoRoot) {
  const dir = join(repoRoot, 'screenshots');
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return { pass: false, findings: [`${dir} が見つからない`] };
  }
  const NAME_PATTERN = /smartphone|mobile|375|sp[-_]|スマホ/i;
  const candidates = entries.filter((f) => IMG_EXT.has(extname(f).toLowerCase()) && NAME_PATTERN.test(f));
  if (candidates.length === 0) {
    return {
      pass: false,
      findings: [
        `${dir} に、スマホ表示最適化のチェック依頼に使ったとわかるスクリーンショットが見つからない` +
          '(ファイル名に smartphone/mobile/375/sp- のいずれかを含めること)',
      ],
    };
  }
  const findings = [];
  let anyVerifiedWidth = false;
  for (const f of candidates) {
    const p = join(dir, f);
    if (extname(f).toLowerCase() !== '.png') continue; // jpgは存在確認のみ
    const buf = readFileSync(p);
    const w = pngWidth(buf);
    if (w == null) {
      findings.push(`${f}: PNGヘッダを読めなかった`);
      continue;
    }
    if (w < 375 || w > 430) {
      findings.push(`${f}: 画像の実測幅が${w}pxで375〜430pxの範囲外(モバイルエミュレーションで撮ったものか確認)`);
    } else {
      anyVerifiedWidth = true;
    }
  }
  if (candidates.length > 0 && !anyVerifiedWidth && findings.length === 0) {
    // 全部jpgだった場合など: 存在はするが幅未検証
    findings.push('候補画像はあるがPNGでの幅検証ができていない(pngで撮り直すか、目視でmanual.mdを確認)');
  }
  return { pass: findings.length === 0, findings, evidence: candidates };
}

export function statOrNull(path) {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}
