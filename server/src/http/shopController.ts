/**
 * OLG-203/204/208/210: 追加starter購入(1200 BP)・ブースター開封(150 BP)・
 * NPC固定買取への売却・NPCシングル購入のHTTPルート。
 *
 * どれも同じ形の再送安全性を要求する: 2回タップ/2回送信しても課金・発行・売却/購入は1回だけになる。
 * クライアントは`Idempotency-Key`ヘッダーへ1回の注文ごとに新しい値を振り、サーバーは
 * それをaccountIdで束縛したreferenceIdへ変換してOLG-200のBP台帳へ渡す
 * (server/src/ledger/starterPurchase.ts・boosterIssuance.ts・npcBuyback.ts)。
 */
import {
  clearOpaqueCookie,
  parseOpaqueCookie,
  resolveCookieProfile,
  type CookieProfile,
} from '../auth/sessionCookies';
import { lookupOpaqueSessionToken } from '../auth/sessionAuthentication';
import {
  createSessionRequestPolicy,
  createSessionRuntimeConfig,
  SessionRuntimeConfigError,
  type SessionRuntimeBindings,
  type SessionRuntimeConfig,
} from '../auth/sessionRuntimeConfig';
import {
  SupabaseSessionStore,
  type SessionPrincipal,
  type SessionStore,
  type SessionStoreCredential,
} from '../auth/supabaseSessionStore';
import {
  OwnershipBpLedgerError,
  SupabaseOwnershipBpLedgerStore,
  type OwnershipBpLedgerStore,
} from '../ledger/ownershipBpLedgerStore';
import { OpenBoosterError, openBooster } from '../ledger/boosterIssuance';
import { PurchaseStarterError, purchaseStarter } from '../ledger/starterPurchase';
import { BuyCardFromNpcError, SellCardToNpcError, buyCardFromNpc, sellCardToNpc } from '../ledger/npcBuyback';
import { releasedStarters, type StarterDefinition } from '../battle/engineBattleAdapter';
import {
  AuthRequestError,
  hasOnlyObjectKeys,
  readAuthJsonObject,
  validateUnsafeAuthRequest,
} from './authRequest';

const STARTER_PURCHASE_PATH = '/me/starter/purchase';
const BOOSTER_OPEN_PATH = '/me/booster/open';
const NPC_BUYBACK_SELL_PATH = '/me/cards/sell';
const NPC_MARKET_BUY_PATH = '/me/cards/buy';
const STARTER_ID_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const PRINTING_ID_PATTERN = /^[1-9][0-9]*-[A-Z][0-9]{3}-[A-Z]{1,3}$/;
const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';
// server/src/ledger/ownershipBpLedgerStore.tsのIDEMPOTENCY_KEY_PATTERNと同じ形。
// このヘッダーはそのままrecord_bp_transaction/reserve_pack_orderのidempotency_keyへ渡すため、
// ここで先に同じ文字種へ絞っておく。
const IDEMPOTENCY_KEY_HEADER_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export interface ShopBindings extends SessionRuntimeBindings {}

export interface ShopDependencies {
  createStore(credential: SessionStoreCredential, signal: AbortSignal): SessionStore;
  createLedgerStore(
    credential: SessionStoreCredential,
    signal: AbortSignal,
  ): OwnershipBpLedgerStore;
  starterCatalog(): StarterDefinition[];
}

const DEFAULT_DEPENDENCIES = Object.freeze({
  createStore: (credential, signal) =>
    new SupabaseSessionStore(credential, { signal, timeoutMs: 7_000 }),
  createLedgerStore: (credential, signal) =>
    new SupabaseOwnershipBpLedgerStore(credential, { signal, timeoutMs: 10_000 }),
  starterCatalog: () => releasedStarters(),
} satisfies ShopDependencies);

function responseHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Pragma', 'no-cache');
  headers.set('X-Content-Type-Options', 'nosniff');
  return headers;
}

function shopJson(body: unknown, status: number, init?: HeadersInit): Response {
  const headers = responseHeaders(init);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), { status, headers });
}

function sessionRequired(profile?: CookieProfile, clear = false): Response {
  const headers = responseHeaders();
  if (profile && clear) {
    headers.append('Set-Cookie', clearOpaqueCookie('session', profile));
  }
  return shopJson({ error: 'SESSION_REQUIRED' }, 401, headers);
}

function integrityFailure(): Response {
  return shopJson({ error: 'SESSION_INTEGRITY_FAILURE' }, 503);
}

function unavailable(): Response {
  return shopJson({ error: 'SHOP_UNAVAILABLE' }, 503);
}

async function resolvePrincipal(
  request: Request,
  config: SessionRuntimeConfig,
  profile: CookieProfile,
  dependencies: ShopDependencies,
): Promise<{ principal: SessionPrincipal } | { response: Response }> {
  const cookie = parseOpaqueCookie(request.headers.get('Cookie'), 'session', profile);
  if (cookie.state !== 'valid') {
    return { response: sessionRequired(profile, cookie.state === 'invalid') };
  }
  const store = dependencies.createStore(config.storeCredential, request.signal);
  const lookup = await lookupOpaqueSessionToken(cookie.token, store, config.cryptoKeys);
  if (lookup.state === 'ready') return { principal: lookup.principal };
  if (lookup.state === 'ambiguous' || lookup.state === 'integrity_failure') {
    return { response: integrityFailure() };
  }
  return { response: sessionRequired(profile, true) };
}

function readIdempotencyKey(request: Request): string {
  const value = request.headers.get(IDEMPOTENCY_KEY_HEADER);
  if (value === null || !IDEMPOTENCY_KEY_HEADER_PATTERN.test(value)) {
    throw new AuthRequestError('AUTH_BODY_INVALID', 400);
  }
  return value;
}

function route(pathname: string):
  | { kind: 'starter-purchase'; method: 'POST' }
  | { kind: 'booster-open'; method: 'POST' }
  | { kind: 'npc-buyback-sell'; method: 'POST' }
  | { kind: 'npc-market-buy'; method: 'POST' }
  | null {
  if (pathname === STARTER_PURCHASE_PATH) return { kind: 'starter-purchase', method: 'POST' };
  if (pathname === BOOSTER_OPEN_PATH) return { kind: 'booster-open', method: 'POST' };
  if (pathname === NPC_BUYBACK_SELL_PATH) return { kind: 'npc-buyback-sell', method: 'POST' };
  if (pathname === NPC_MARKET_BUY_PATH) return { kind: 'npc-market-buy', method: 'POST' };
  return null;
}

export function createShopRequestHandler(
  dependencies: ShopDependencies = DEFAULT_DEPENDENCIES,
): (request: Request, bindings: ShopBindings) => Promise<Response | null> {
  return async (request, bindings) => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return null;
    }
    const matched = route(url.pathname);
    if (!matched) return null;
    if (request.method !== matched.method) {
      return shopJson({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: matched.method });
    }

    try {
      const policy = createSessionRequestPolicy(bindings);
      validateUnsafeAuthRequest(request, policy.appOrigin);
      const idempotencyKey = readIdempotencyKey(request);

      let starterId: string | undefined;
      let printingId: string | undefined;
      if (matched.kind === 'starter-purchase') {
        const body = await readAuthJsonObject(request);
        if (!hasOnlyObjectKeys(body, ['starterId'])) {
          throw new AuthRequestError('AUTH_BODY_INVALID', 400);
        }
        if (typeof body.starterId !== 'string' || !STARTER_ID_PATTERN.test(body.starterId)) {
          throw new AuthRequestError('AUTH_BODY_INVALID', 400);
        }
        starterId = body.starterId;
      } else if (matched.kind === 'npc-buyback-sell' || matched.kind === 'npc-market-buy') {
        const body = await readAuthJsonObject(request);
        if (!hasOnlyObjectKeys(body, ['printingId'])) {
          throw new AuthRequestError('AUTH_BODY_INVALID', 400);
        }
        if (typeof body.printingId !== 'string' || !PRINTING_ID_PATTERN.test(body.printingId)) {
          throw new AuthRequestError('AUTH_BODY_INVALID', 400);
        }
        printingId = body.printingId;
      } else {
        // booster-open: exact `{}` body(排出テーブル・価格はサーバーが版付きで持つため、
        // クライアントから中身を指定させない)
        const body = await readAuthJsonObject(request);
        if (!hasOnlyObjectKeys(body, [])) {
          throw new AuthRequestError('AUTH_BODY_INVALID', 400);
        }
      }

      const config = createSessionRuntimeConfig(bindings);
      const profile = resolveCookieProfile(config.appEnvironment, request.url);
      const resolution = await resolvePrincipal(request, config, profile, dependencies);
      if ('response' in resolution) return resolution.response;

      const ledgerStore = dependencies.createLedgerStore(config.storeCredential, request.signal);

      if (matched.kind === 'starter-purchase') {
        if (starterId === undefined) throw new AuthRequestError('AUTH_BODY_INVALID', 400);
        let outcome;
        try {
          outcome = await purchaseStarter(ledgerStore, {
            accountId: resolution.principal.accountId,
            starterId,
            idempotencyKey,
            catalog: dependencies.starterCatalog(),
          });
        } catch (error) {
          if (error instanceof PurchaseStarterError) {
            if (error.code === 'STARTER_NOT_FOUND') {
              return shopJson({ error: 'STARTER_NOT_FOUND' }, 404);
            }
            return shopJson({ error: 'STARTER_NOT_RELEASED' }, 403);
          }
          throw error;
        }

        if (outcome.outcome === 'insufficient_balance') {
          return shopJson({ error: 'BP_INSUFFICIENT_BALANCE', balance: outcome.balance }, 409);
        }
        return shopJson(
          {
            starterId: outcome.starterId,
            instanceIds: outcome.instanceIds,
            balanceAfter: outcome.balanceAfter,
          },
          201,
        );
      }

      if (matched.kind === 'npc-buyback-sell') {
        if (printingId === undefined) throw new AuthRequestError('AUTH_BODY_INVALID', 400);
        let outcome;
        try {
          outcome = await sellCardToNpc(ledgerStore, {
            accountId: resolution.principal.accountId,
            printingId,
            idempotencyKey,
          });
        } catch (error) {
          if (error instanceof SellCardToNpcError) {
            return shopJson({ error: 'PRINTING_NOT_FOUND' }, 404);
          }
          throw error;
        }

        if (outcome.outcome === 'no_sellable_instance') {
          return shopJson({ error: 'NPC_BUYBACK_NO_SELLABLE_INSTANCE' }, 409);
        }
        if (outcome.outcome === 'account_daily_cap_exceeded') {
          return shopJson(
            { error: 'NPC_BUYBACK_ACCOUNT_DAILY_CAP_EXCEEDED', remainingBp: outcome.remainingBp },
            409,
          );
        }
        if (outcome.outcome === 'account_oracle_cap_exceeded') {
          return shopJson(
            { error: 'NPC_BUYBACK_ACCOUNT_ORACLE_CAP_EXCEEDED', soldToday: outcome.soldToday },
            409,
          );
        }
        if (outcome.outcome === 'global_daily_cap_exceeded') {
          return shopJson({ error: 'NPC_BUYBACK_GLOBAL_DAILY_CAP_EXCEEDED' }, 409, {
            'Retry-After': '3600',
          });
        }
        return shopJson(
          {
            instanceId: outcome.instanceId,
            priceBp: outcome.priceBp,
            balanceAfter: outcome.balanceAfter,
          },
          200,
        );
      }

      if (matched.kind === 'npc-market-buy') {
        if (printingId === undefined) throw new AuthRequestError('AUTH_BODY_INVALID', 400);
        let outcome;
        try {
          outcome = await buyCardFromNpc(ledgerStore, {
            accountId: resolution.principal.accountId,
            printingId,
            idempotencyKey,
          });
        } catch (error) {
          if (error instanceof BuyCardFromNpcError) {
            return shopJson({ error: 'PRINTING_NOT_FOUND' }, 404);
          }
          throw error;
        }

        if (outcome.outcome === 'no_stock') {
          return shopJson({ error: 'NPC_MARKET_NO_STOCK' }, 409);
        }
        if (outcome.outcome === 'account_oracle_purchase_cap_exceeded') {
          return shopJson(
            {
              error: 'NPC_MARKET_ACCOUNT_ORACLE_PURCHASE_CAP_EXCEEDED',
              boughtRecently: outcome.boughtRecently,
            },
            409,
          );
        }
        if (outcome.outcome === 'insufficient_balance') {
          return shopJson({ error: 'BP_INSUFFICIENT_BALANCE', balance: outcome.balance }, 409);
        }
        return shopJson(
          {
            instanceId: outcome.instanceId,
            priceBp: outcome.priceBp,
            balanceAfter: outcome.balanceAfter,
          },
          200,
        );
      }

      // booster-open: bodyは事前検査(exact `{}`)済み。排出テーブル・価格はサーバーが
      // 版付きで持つため、クライアントから中身を指定させない
      let outcome;
      try {
        outcome = await openBooster(ledgerStore, {
          accountId: resolution.principal.accountId,
          idempotencyKey,
        });
      } catch (error) {
        if (error instanceof OpenBoosterError) {
          return shopJson({ error: 'BOOSTER_ORDER_CONTENDED' }, 503, { 'Retry-After': '1' });
        }
        throw error;
      }

      if (outcome.outcome === 'insufficient_balance') {
        return shopJson({ error: 'BP_INSUFFICIENT_BALANCE', balance: outcome.balance }, 409);
      }
      return shopJson(
        {
          pityState: outcome.pityState,
          printingIds: outcome.printingIds,
          instanceIds: outcome.instanceIds,
          balanceAfter: outcome.balanceAfter,
        },
        201,
      );
    } catch (error) {
      if (error instanceof AuthRequestError) {
        return shopJson({ error: error.code }, error.status);
      }
      if (error instanceof SessionRuntimeConfigError) return unavailable();
      if (error instanceof OwnershipBpLedgerError) return unavailable();
      return unavailable();
    }
  };
}

export const handleShopRequest = createShopRequestHandler();
