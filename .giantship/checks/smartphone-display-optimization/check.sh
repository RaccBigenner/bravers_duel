#!/usr/bin/env bash
# 契約「スマホ表示最適化の保証」の機械検査エントリポイント。exit 0 = 合格。
# (.giantship/contracts/smartphone-display-optimization.md)
#
# 本体は run.mjs (node)。ここでは node の有無だけ確認して渡す。
# run.mjs は必要なら `npm install` と `npm run --workspace web build` を自分で行い、
# playwright(chromium)で実測する。機械で見られない項目は manual.md へ。
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
    echo "node が見つからない。この検査には Node.js が必要です。" >&2
    exit 1
fi

node "$DIR/run.mjs"
