/**
 * OLG-105: production環境（既定 https://play.racc.games）の疎通smoke test。
 *
 * scripts/smoke-development.mjs / scripts/smoke-staging.mjsと同型。確認するのは
 * 「bindingsが正しく生きているか」だけ:
 *   1. GET /health が {status:'ok', environment:'production', checks:{worker,durableObject,durableObjectSqlite}:true} を返す
 *   2. GET / が同一originからSPA（Workers Static Assets経由のindex.html + #root）を返す
 *
 * stagingでのsmoke通過を確認した後、production昇格の最終確認としてpromote.ymlから実行する。
 * 実resource（Cloudflare Worker route + Supabase production project）が用意されるまで
 * このscriptは失敗する。用意手順はdocs/OLG-105_PRODUCTION_PROMOTION.mdを参照。
 */

export function smokeFailure(message) {
  return new Error(`production smoke: ${message}`);
}

function withDeadline(promise, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(smokeFailure(`${label} timeout`)), timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function assertOrigin(origin) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    throw smokeFailure('origin指定が不正です');
  }
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash) {
    throw smokeFailure('originはhttps://host のみ許可します');
  }
  return url.origin;
}

/** @param {{origin?: string, fetchImpl?: typeof fetch, timeoutMs?: number}} [options] */
export async function checkProductionHealth({
  origin = 'https://play.racc.games',
  fetchImpl = fetch,
  timeoutMs = 10_000,
} = {}) {
  const appOrigin = assertOrigin(origin);
  const response = await withDeadline(
    fetchImpl(`${appOrigin}/health`, { method: 'GET' }),
    timeoutMs,
    'GET /health',
  );
  if (response.status !== 200) {
    throw smokeFailure(`/health status=${response.status}`);
  }
  const body = await withDeadline(response.json(), timeoutMs, '/health body');
  if (
    body?.status !== 'ok' ||
    body?.environment !== 'production' ||
    body?.checks?.worker !== true ||
    body?.checks?.durableObject !== true ||
    body?.checks?.durableObjectSqlite !== true
  ) {
    throw smokeFailure('/health の応答形状が不正です');
  }
  return body;
}

/** @param {{origin?: string, fetchImpl?: typeof fetch, timeoutMs?: number}} [options] */
export async function checkProductionAssets({
  origin = 'https://play.racc.games',
  fetchImpl = fetch,
  timeoutMs = 10_000,
} = {}) {
  const appOrigin = assertOrigin(origin);
  const response = await withDeadline(fetchImpl(`${appOrigin}/`, { method: 'GET' }), timeoutMs, 'GET /');
  if (response.status !== 200) {
    throw smokeFailure(`/ status=${response.status}`);
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.startsWith('text/html')) {
    throw smokeFailure('/ のcontent-typeがtext/htmlではありません');
  }
  const html = await withDeadline(response.text(), timeoutMs, '/ body');
  if (!html.includes('id="root"') || !html.includes("BRAVER'S DUEL")) {
    throw smokeFailure('/ の応答がSPA shellに見えません');
  }
  return { ok: true };
}

async function main() {
  const origin = process.env.PLAY_ORIGIN ?? 'https://play.racc.games';
  await checkProductionHealth({ origin });
  await checkProductionAssets({ origin });
  console.log(`production smoke: ok (${origin})`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'production smoke: 失敗しました');
    process.exitCode = 1;
  });
}
