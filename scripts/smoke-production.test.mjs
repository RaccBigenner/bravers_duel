import assert from 'node:assert/strict';
import test from 'node:test';
import { checkProductionAssets, checkProductionHealth } from './smoke-production.mjs';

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
  environment: 'production',
  checks: { worker: true, durableObject: true, durableObjectSqlite: true },
};

test('checkProductionHealth: 正常な/healthをそのまま返す', async () => {
  const calls = [];
  const result = await checkProductionHealth({
    origin: 'https://play.racc.games',
    fetchImpl: async (url) => {
      calls.push(url);
      return jsonResponse(HEALTHY_BODY);
    },
  });
  assert.deepEqual(result, HEALTHY_BODY);
  assert.deepEqual(calls, ['https://play.racc.games/health']);
});

test('checkProductionHealth: environmentが違えば拒否する', async () => {
  await assert.rejects(
    checkProductionHealth({
      origin: 'https://play.racc.games',
      fetchImpl: async () => jsonResponse({ ...HEALTHY_BODY, environment: 'staging' }),
    }),
    /production smoke:/,
  );
});

test('checkProductionHealth: durableObjectSqlite falseは拒否する', async () => {
  await assert.rejects(
    checkProductionHealth({
      origin: 'https://play.racc.games',
      fetchImpl: async () =>
        jsonResponse({ ...HEALTHY_BODY, checks: { ...HEALTHY_BODY.checks, durableObjectSqlite: false } }),
    }),
    /production smoke:/,
  );
});

test('checkProductionHealth: 200以外のstatusは拒否する', async () => {
  await assert.rejects(
    checkProductionHealth({
      origin: 'https://play.racc.games',
      fetchImpl: async () => jsonResponse({}, { status: 503 }),
    }),
    /production smoke:/,
  );
});

test('checkProductionHealth: httpのoriginは拒否する', async () => {
  await assert.rejects(
    checkProductionHealth({ origin: 'http://play.racc.games', fetchImpl: async () => jsonResponse(HEALTHY_BODY) }),
    /production smoke:/,
  );
});

test('checkProductionAssets: SPA shellを確認できれば通す', async () => {
  const result = await checkProductionAssets({
    origin: 'https://play.racc.games',
    fetchImpl: async () => htmlResponse('<html><body><div id="root"></div><title>BRAVER\'S DUEL</title></body></html>'),
  });
  assert.deepEqual(result, { ok: true });
});

test('checkProductionAssets: JSON応答（Worker未配線）は拒否する', async () => {
  await assert.rejects(
    checkProductionAssets({ origin: 'https://play.racc.games', fetchImpl: async () => jsonResponse({}) }),
    /production smoke:/,
  );
});

test('checkProductionAssets: root要素が無ければ拒否する', async () => {
  await assert.rejects(
    checkProductionAssets({
      origin: 'https://play.racc.games',
      fetchImpl: async () => htmlResponse('<html><body>empty</body></html>'),
    }),
    /production smoke:/,
  );
});
