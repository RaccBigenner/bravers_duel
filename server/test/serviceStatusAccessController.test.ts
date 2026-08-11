import { describe, expect, it, vi } from 'vitest';
import { AUTH_CLIENT_HEADER, AUTH_CLIENT_HEADER_VALUE } from '../src/http/authRequest';
import {
  createServiceStatusAccessRequestHandler,
  type ServiceStatusAccessBindings,
  type ServiceStatusAccessDependencies,
} from '../src/http/serviceStatusAccessController';
import type { ServiceStatusCoordinatorPort } from '../src/status/serviceStatusDurableObject';
import type { ServiceStatusResponse } from '@bravers/protocol';

const ORIGIN = 'http://127.0.0.1:8787';
const ADMIN_TOKEN = 'test-only-admin-token';

function localBindings(overrides: Partial<ServiceStatusAccessBindings> = {}): ServiceStatusAccessBindings {
  return {
    APP_ENV: 'local',
    APP_ORIGIN: ORIGIN,
    SERVICE_STATUS_ADMIN_TOKEN: ADMIN_TOKEN,
    ...overrides,
  };
}

const NORMAL_STATUS: ServiceStatusResponse = {
  type: 'serviceStatus',
  level: 'normal',
  message: null,
  disabledFeatures: [],
  updatedAtEpochMs: 0,
};

const MAINTENANCE_STATUS: ServiceStatusResponse = {
  type: 'serviceStatus',
  level: 'maintenance',
  message: '19:00-19:30 メンテナンス予定',
  disabledFeatures: ['duelSpace', 'quickMatch'],
  updatedAtEpochMs: 1_723_000_000_000,
};

function testFlow(initial: ServiceStatusResponse = NORMAL_STATUS) {
  const get = vi.fn(async (): Promise<ServiceStatusResponse> => initial);
  const set = vi.fn(async (): Promise<ServiceStatusResponse> => MAINTENANCE_STATUS);
  const port = { get, set } as unknown as ServiceStatusCoordinatorPort;
  const statusStub = vi.fn((_bindings: ServiceStatusAccessBindings) => port);
  const dependencies = { statusStub } satisfies ServiceStatusAccessDependencies;
  return { handle: createServiceStatusAccessRequestHandler(dependencies), get, set, statusStub };
}

interface RequestOptions {
  path: string;
  method?: string;
  origin?: string | null;
  fetchSite?: string | null;
  clientHeader?: string | null;
  contentType?: string | null;
  authorization?: string | null;
  body?: BodyInit;
}

function req(options: RequestOptions): Request {
  const method = options.method ?? 'GET';
  const headers = new Headers();
  if (method === 'POST') {
    if (options.origin !== null) headers.set('Origin', options.origin ?? ORIGIN);
    if (options.contentType !== null) {
      headers.set('Content-Type', options.contentType ?? 'application/json');
    }
  }
  if (options.fetchSite !== null) headers.set('Sec-Fetch-Site', options.fetchSite ?? 'same-origin');
  if (options.clientHeader !== null) {
    headers.set(AUTH_CLIENT_HEADER, options.clientHeader ?? AUTH_CLIENT_HEADER_VALUE);
  }
  if (options.authorization !== null && options.authorization !== undefined) {
    headers.set('Authorization', options.authorization);
  }
  return new Request(`${ORIGIN}${options.path}`, {
    method,
    headers,
    ...(method === 'POST' ? { body: options.body ?? '{}' } : {}),
  });
}

function expectNoStore(response: Response | null): void {
  expect(response?.headers.get('Cache-Control')).toBe('no-store');
  expect(response?.headers.get('Pragma')).toBe('no-cache');
  expect(response?.headers.get('X-Content-Type-Options')).toBe('nosniff');
}

describe('OLG-407 service status access controller', () => {
  it('未知pathは処理せずnullを返す（他コントローラへ委譲する）', async () => {
    const flow = testFlow();
    const response = await flow.handle(req({ path: '/unrelated' }), localBindings());
    expect(response).toBeNull();
  });

  it('GET /statusはセッション無し・SUPABASE設定無しでも読める', async () => {
    const flow = testFlow();
    const response = await flow.handle(req({ path: '/status' }), localBindings());
    expect(response?.status).toBe(200);
    expectNoStore(response);
    expect(await response?.json()).toEqual(NORMAL_STATUS);
    expect(flow.get).toHaveBeenCalledOnce();
  });

  it('POST /statusは405 Allow:GETを返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(req({ path: '/status', method: 'POST' }), localBindings());
    expect(response?.status).toBe(405);
    expect(response?.headers.get('Allow')).toBe('GET');
  });

  it('GET /statusはsame-origin fetch metadataと固定headerを要求する', async () => {
    const flow = testFlow();
    const wrongSite = await flow.handle(
      req({ path: '/status', fetchSite: 'cross-site' }),
      localBindings(),
    );
    expect(wrongSite?.status).toBe(403);

    const missingClientHeader = await flow.handle(
      req({ path: '/status', clientHeader: null }),
      localBindings(),
    );
    expect(missingClientHeader?.status).toBe(403);
    expect(flow.get).not.toHaveBeenCalled();
  });

  it('GET /status/adminは405 Allow:POSTを返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(req({ path: '/status/admin' }), localBindings());
    expect(response?.status).toBe(405);
    expect(response?.headers.get('Allow')).toBe('POST');
  });

  const validSetBody = JSON.stringify({
    level: 'maintenance',
    message: '19:00-19:30 メンテナンス予定',
    disabledFeatures: ['duelSpace', 'quickMatch'],
  });

  it('SERVICE_STATUS_ADMIN_TOKEN未設定の環境ではAuthorizationがあっても503で拒否する（fail closed）', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({
        path: '/status/admin',
        method: 'POST',
        authorization: `Bearer ${ADMIN_TOKEN}`,
        body: validSetBody,
      }),
      localBindings({ SERVICE_STATUS_ADMIN_TOKEN: undefined }),
    );
    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({ error: 'SERVICE_STATUS_ADMIN_UNAVAILABLE' });
    expect(flow.set).not.toHaveBeenCalled();
  });

  it('Authorizationが無い/一致しないと403で拒否する', async () => {
    const flow = testFlow();
    const missing = await flow.handle(
      req({ path: '/status/admin', method: 'POST', authorization: null, body: validSetBody }),
      localBindings(),
    );
    expect(missing?.status).toBe(403);
    expect(await missing?.json()).toEqual({ error: 'SERVICE_STATUS_ADMIN_TOKEN_INVALID' });

    const wrong = await flow.handle(
      req({
        path: '/status/admin',
        method: 'POST',
        authorization: 'Bearer not-the-token',
        body: validSetBody,
      }),
      localBindings(),
    );
    expect(wrong?.status).toBe(403);
    expect(flow.set).not.toHaveBeenCalled();
  });

  it('unsafe origin検査（Origin不一致・Sec-Fetch-Site不一致）で403を返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({
        path: '/status/admin',
        method: 'POST',
        origin: 'https://evil.example',
        authorization: `Bearer ${ADMIN_TOKEN}`,
        body: validSetBody,
      }),
      localBindings(),
    );
    expect(response?.status).toBe(403);
    expect(flow.set).not.toHaveBeenCalled();
  });

  it('正しいtokenと本文であれば状態を書き換えて返す', async () => {
    const flow = testFlow();
    const response = await flow.handle(
      req({
        path: '/status/admin',
        method: 'POST',
        authorization: `Bearer ${ADMIN_TOKEN}`,
        body: validSetBody,
      }),
      localBindings(),
    );
    expect(response?.status).toBe(200);
    expectNoStore(response);
    expect(await response?.json()).toEqual(MAINTENANCE_STATUS);
    expect(flow.set).toHaveBeenCalledWith({
      level: 'maintenance',
      message: '19:00-19:30 メンテナンス予定',
      disabledFeatures: ['duelSpace', 'quickMatch'],
    });
  });

  it('本文が不正（未知level・余分key）なら400を返す', async () => {
    const flow = testFlow();
    for (const body of [
      JSON.stringify({ level: 'down', message: null, disabledFeatures: [] }),
      JSON.stringify({ level: 'normal', message: null, disabledFeatures: [], extra: true }),
    ]) {
      const response = await flow.handle(
        req({ path: '/status/admin', method: 'POST', authorization: `Bearer ${ADMIN_TOKEN}`, body }),
        localBindings(),
      );
      expect(response?.status, body).toBe(400);
    }
    expect(flow.set).not.toHaveBeenCalled();
  });
});
