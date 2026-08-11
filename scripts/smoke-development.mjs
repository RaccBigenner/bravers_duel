/**
 * OLG-103: development環境（既定 https://dev-play.racc.games）の疎通smoke test。
 *
 * 確認するのは「bindingsが正しく生きているか」だけ:
 *   1. GET /health が {status:'ok', environment:'development', checks:{worker,durableObject,durableObjectSqlite}:true} を返す
 *      → APP_ENV/MATCH_DOのDurable Object bindingが本物のCloudflare上で解決できている
 *   2. GET / が同一originからSPA（Workers Static Assets経由のindex.html + #root）を返す
 *      → assets bindingがWorkerと同一originで配信できている
 *
 * ゲスト開始→NPC戦→復帰などのシナリオE2E（OLG-128）はここでは扱わない。実resource
 * （Cloudflare Worker route + Supabase dev project）が用意されるまでこのscriptは失敗する。
 * 用意手順はdocs/OLG-103_DEVELOPMENT_ENVIRONMENT.mdを参照。
 */

export function smokeFailure(message) {
  return new Error(`development smoke: ${message}`);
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
export async function checkDevelopmentHealth({
  origin = 'https://dev-play.racc.games',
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
    body?.environment !== 'development' ||
    body?.checks?.worker !== true ||
    body?.checks?.durableObject !== true ||
    body?.checks?.durableObjectSqlite !== true
  ) {
    throw smokeFailure('/health の応答形状が不正です');
  }
  return body;
}

/** @param {{origin?: string, fetchImpl?: typeof fetch, timeoutMs?: number}} [options] */
export async function checkDevelopmentAssets({
  origin = 'https://dev-play.racc.games',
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
  const origin = process.env.DEV_PLAY_ORIGIN ?? 'https://dev-play.racc.games';
  await checkDevelopmentHealth({ origin });
  await checkDevelopmentAssets({ origin });
  console.log(`development smoke: ok (${origin})`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'development smoke: 失敗しました');
    process.exitCode = 1;
  });
}
