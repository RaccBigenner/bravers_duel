import assert from 'node:assert/strict';
import test from 'node:test';
import { checkStagingAssets, checkStagingHealth } from './smoke-staging.mjs';

function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

function htmlResponse(html, init = {}) {
  return new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    ...init,
  });
}

const HEALTHY_BODY = {
  status: 'ok',
  environment: 'staging',
  checks: { worker: true, durableObject: true, durableObjectSqlite: true },
};

test('checkStagingHealth: 正常な/healthをそのまま返す', async () => {
  const calls = [];
  const result = await checkStagingHealth({
    origin: 'https://stg-play.racc.games',
    fetchImpl: async (url) => {
      calls.push(url);
      return jsonResponse(HEALTHY_BODY);
    },
  });
  assert.deepEqual(result, HEALTHY_BODY);
  assert.deepEqual(calls, ['https://stg-play.racc.games/health']);
});

test('checkStagingHealth: environmentが違えば拒否する', async () => {
  await assert.rejects(
    checkStagingHealth({
      origin: 'https://stg-play.racc.games',
      fetchImpl: async () => jsonResponse({ ...HEALTHY_BODY, environment: 'development' }),
    }),
    /staging smoke:/,
  );
});

test('checkStagingHealth: durableObjectSqlite falseは拒否する', async () => {
  await assert.rejects(
    checkStagingHealth({
      origin: 'https://stg-play.racc.games',
      fetchImpl: async () =>
        jsonResponse({ ...HEALTHY_BODY, checks: { ...HEALTHY_BODY.checks, durableObjectSqlite: false } }),
    }),
    /staging smoke:/,
  );
});

test('checkStagingHealth: 200以外のstatusは拒否する', async () => {
  await assert.rejects(
    checkStagingHealth({
      origin: 'https://stg-play.racc.games',
      fetchImpl: async () => jsonResponse({}, { status: 503 }),
    }),
    /staging smoke:/,
  );
});

test('checkStagingHealth: httpのoriginは拒否する', async () => {
  await assert.rejects(
    checkStagingHealth({ origin: 'http://stg-play.racc.games', fetchImpl: async () => jsonResponse(HEALTHY_BODY) }),
    /staging smoke:/,
  );
});

test('checkStagingAssets: SPA shellを確認できれば通す', async () => {
  const result = await checkStagingAssets({
    origin: 'https://stg-play.racc.games',
    fetchImpl: async () => htmlResponse('<html><body><div id="root"></div><title>BRAVER\'S DUEL</title></body></html>'),
  });
  assert.deepEqual(result, { ok: true });
});

test('checkStagingAssets: JSON応答（Worker未配線）は拒否する', async () => {
  await assert.rejects(
    checkStagingAssets({ origin: 'https://stg-play.racc.games', fetchImpl: async () => jsonResponse({}) }),
    /staging smoke:/,
  );
});

test('checkStagingAssets: root要素が無ければ拒否する', async () => {
  await assert.rejects(
    checkStagingAssets({
      origin: 'https://stg-play.racc.games',
      fetchImpl: async () => htmlResponse('<html><body>empty</body></html>'),
    }),
    /staging smoke:/,
  );
});
