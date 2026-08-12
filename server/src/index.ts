import { PROTOCOL_SCAFFOLD } from '@bravers/protocol';
import { handleAuthRequest } from './http/authController';
import { handleIdentityLinkRequest } from './http/identityLinkController';
import { handleCollectionRequest } from './http/collectionController';
import { handleDeckRequest } from './http/deckController';
import { handleMatchAccessRequest } from './http/matchAccessController';
import { handleRoomAccessRequest } from './http/roomAccessController';
import { handleDuelSpaceAccessRequest } from './http/duelSpaceAccessController';
import { handleQueueAccessRequest } from './http/queueAccessController';
import { handleServiceStatusAccessRequest } from './http/serviceStatusAccessController';
import { handleShopRequest } from './http/shopController';
import { handleSupportAccessRequest } from './http/supportAccessController';
import { handleReportAccessRequest } from './http/reportAccessController';
import { handleNpcStockAdminRequest } from './http/npcStockAdminController';
import { runDailyStockAdjustmentScheduled } from './ledger/npcStockScheduled';
import { handleSupportAdminAccessRequest } from './http/supportAdminAccessController';
export { MatchDO, matchIdFromPath } from './match/matchDurableObject';
export { SessionCoordinatorDO } from './session/sessionCoordinatorDurableObject';
export { RoomCoordinatorDO } from './room/roomCoordinatorDurableObject';
export { DuelSpaceDO } from './duelspace/duelSpaceDurableObject';
export { QueueDO } from './queue/queueDurableObject';
export { ServiceStatusDO } from './status/serviceStatusDurableObject';

const HEALTH_MATCH_ID = 'olg-102-health';

export const SERVER_FOUNDATION = {
  packageName: '@bravers/server',
  protocolVersion: PROTOCOL_SCAFFOLD.version,
  operational: true,
  gameProtocolOperational: PROTOCOL_SCAFFOLD.operational,
} as const;

function json(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify(body), { ...init, headers });
}

async function health(env: Env): Promise<Response> {
  try {
    const runtimeEnv = env as Env & { OLG102_RUN_ID?: string };
    const id = env.MATCH_DO.idFromName(HEALTH_MATCH_ID);
    const durableObjectSqlite = await env.MATCH_DO.get(id).sqliteReady();
    return json({
      status: 'ok',
      service: '@bravers/server',
      environment: env.APP_ENV,
      runId: runtimeEnv.OLG102_RUN_ID ?? null,
      checks: {
        worker: true,
        durableObject: true,
        durableObjectSqlite,
      },
    });
  } catch {
    return json({ status: 'error', service: '@bravers/server' }, { status: 503 });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/health') {
      return health(env);
    }

    const statusResponse = await handleServiceStatusAccessRequest(request, env);
    if (statusResponse) return statusResponse;

    const matchResponse = await handleMatchAccessRequest(request, env);
    if (matchResponse) return matchResponse;

    const roomResponse = await handleRoomAccessRequest(request, env);
    if (roomResponse) return roomResponse;

    const duelSpaceResponse = await handleDuelSpaceAccessRequest(request, env);
    if (duelSpaceResponse) return duelSpaceResponse;

    const queueResponse = await handleQueueAccessRequest(request, env);
    if (queueResponse) return queueResponse;

    const collectionResponse = await handleCollectionRequest(request, env);
    if (collectionResponse) return collectionResponse;

    const shopResponse = await handleShopRequest(request, env);
    if (shopResponse) return shopResponse;

    const npcStockAdminResponse = await handleNpcStockAdminRequest(request, env);
    if (npcStockAdminResponse) return npcStockAdminResponse;

    const deckResponse = await handleDeckRequest(request, env);
    if (deckResponse) return deckResponse;

    const supportResponse = await handleSupportAccessRequest(request, env);
    if (supportResponse) return supportResponse;

    const reportResponse = await handleReportAccessRequest(request, env);
    if (reportResponse) return reportResponse;

    const supportAdminResponse = await handleSupportAdminAccessRequest(request, env);
    if (supportAdminResponse) return supportAdminResponse;

    const authResponse = await handleAuthRequest(request, env);
    if (authResponse) return authResponse;

    const identityLinkResponse = await handleIdentityLinkRequest(request, env);
    if (identityLinkResponse) return identityLinkResponse;

    return json({ error: 'NOT_FOUND' }, { status: 404 });
  },

  // OLG-209残り: 毎日04:00 JSTのNPC在庫SELLABLE⇔ARCHIVE振り分け(server/wrangler.jsoncの
  // triggers.crons)。失敗時はnpcStockScheduled.tsのコメントの通りあえて握りつぶさず投げる。
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await runDailyStockAdjustmentScheduled(controller.scheduledTime, env);
  },
} satisfies ExportedHandler<Env>;
