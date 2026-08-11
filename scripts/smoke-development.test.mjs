import assert from 'node:assert/strict';
import test from 'node:test';
import { checkDevelopmentAssets, checkDevelopmentHealth } from './smoke-development.mjs';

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
  environment: 'development',
  checks: { worker: true, durableObject: true, durableObjectSqlite: true },
};

test('checkDevelopmentHealth: 正常な/healthをそのまま返す', async () => {
  const calls = [];
  const result = await checkDevelopmentHealth({
    origin: 'https://dev-play.racc.games',
    fetchImpl: async (url) => {
      calls.push(url);
      return jsonResponse(HEALTHY_BODY);
    },
  });
  assert.deepEqual(result, HEALTHY_BODY);
  assert.deepEqual(calls, ['https://dev-play.racc.games/health']);
});

test('checkDevelopmentHealth: environmentが違えば拒否する', async () => {
  await assert.rejects(
    checkDevelopmentHealth({
      origin: 'https://dev-play.racc.games',
      fetchImpl: async () => jsonResponse({ ...HEALTHY_BODY, environment: 'local' }),
    }),
    /development smoke:/,
  );
});

test('checkDevelopmentHealth: durableObjectSqlite falseは拒否する', async () => {
  await assert.rejects(
    checkDevelopmentHealth({
      origin: 'https://dev-play.racc.games',
      fetchImpl: async () =>
        jsonResponse({ ...HEALTHY_BODY, checks: { ...HEALTHY_BODY.checks, durableObjectSqlite: false } }),
    }),
    /development smoke:/,
  );
});

test('checkDevelopmentHealth: 200以外のstatusは拒否する', async () => {
  await assert.rejects(
    checkDevelopmentHealth({
      origin: 'https://dev-play.racc.games',
      fetchImpl: async () => jsonResponse({}, { status: 503 }),
    }),
    /development smoke:/,
  );
});

test('checkDevelopmentHealth: httpのoriginは拒否する', async () => {
  await assert.rejects(
    checkDevelopmentHealth({ origin: 'http://dev-play.racc.games', fetchImpl: async () => jsonResponse(HEALTHY_BODY) }),
    /development smoke:/,
  );
});

test('checkDevelopmentAssets: SPA shellを確認できれば通す', async () => {
  const result = await checkDevelopmentAssets({
    origin: 'https://dev-play.racc.games',
    fetchImpl: async () => htmlResponse('<html><body><div id="root"></div><title>BRAVER\'S DUEL</title></body></html>'),
  });
  assert.deepEqual(result, { ok: true });
});

test('checkDevelopmentAssets: JSON応答（Worker未配線）は拒否する', async () => {
  await assert.rejects(
    checkDevelopmentAssets({ origin: 'https://dev-play.racc.games', fetchImpl: async () => jsonResponse({}) }),
    /development smoke:/,
  );
});

test('checkDevelopmentAssets: root要素が無ければ拒否する', async () => {
  await assert.rejects(
    checkDevelopmentAssets({
      origin: 'https://dev-play.racc.games',
      fetchImpl: async () => htmlResponse('<html><body>empty</body></html>'),
    }),
    /development smoke:/,
  );
});
