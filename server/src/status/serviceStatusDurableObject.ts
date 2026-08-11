import { DurableObject } from 'cloudflare:workers';
import {
  parseServiceStatusUpdateInput,
  type ServiceStatusResponse,
  type ServiceStatusUpdateInput,
} from '@bravers/protocol';

/**
 * OLG-407: 障害/混雑/メンテナンス/機能停止の状態表示（G4）の土台。
 *
 * 設計: docs/ONLINE_SERVICE_DESIGN_2026-07-29.md 2885行「障害/混雑/メンテナンス/feature停止の状態表示」。
 * `DuelSpaceDO`/`QueueDO`と同じ形（単一グローバルDO・exact validator・fail closed）に揃える。
 *
 * **意図的に縮小した範囲（土台のみ）:**
 * - queue滞留やエラー率からの自動検知は持たない。値は常に運用者が`set`で明示的に書いた
 *   ものだけ（`serviceStatusAccessController.ts`の管理者専用endpoint経由）
 * - 状態はlocale非依存の単一グローバル値（多言語文言はOLG-802のlocale基盤待ち）
 * - 変更履歴・監査ログは持たない（誰がいつ書いたかはserver側logのみ）
 */

const STATUS_STATE_KEY = 'service-status-v1';

const DEFAULT_STATUS: ServiceStatusResponse = {
  type: 'serviceStatus',
  level: 'normal',
  message: null,
  disabledFeatures: [],
  updatedAtEpochMs: 0,
};

export class ServiceStatusDO extends DurableObject<Env> {
  /** 現在の状態を返す。未設定なら平常（`DEFAULT_STATUS`）を返す。 */
  async get(): Promise<ServiceStatusResponse> {
    const stored = await this.ctx.storage.get<ServiceStatusResponse>(STATUS_STATE_KEY);
    return stored ?? DEFAULT_STATUS;
  }

  /** 運用者が状態を書き換える。呼び出し元（controller）が管理者認証を済ませている前提。 */
  async set(input: ServiceStatusUpdateInput): Promise<ServiceStatusResponse> {
    const parsed = parseServiceStatusUpdateInput(input);
    if (!parsed) throw new TypeError('SERVICE_STATUS_UPDATE_INPUT_INVALID');
    const next: ServiceStatusResponse = { type: 'serviceStatus', ...parsed, updatedAtEpochMs: Date.now() };
    await this.ctx.storage.put(STATUS_STATE_KEY, next);
    return next;
  }
}

export interface ServiceStatusNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): ServiceStatusCoordinatorPort;
}

export interface ServiceStatusCoordinatorPort {
  get(): Promise<ServiceStatusResponse>;
  set(input: ServiceStatusUpdateInput): Promise<ServiceStatusResponse>;
}

export interface ServiceStatusBindings {
  SERVICE_STATUS_DO?: ServiceStatusNamespace;
}

/** 初期版はlocale非依存の単一グローバル状態のみ。 */
export const SERVICE_STATUS_DEFAULT_ID = 'global';

export function serviceStatusCoordinatorStub(bindings: ServiceStatusBindings): ServiceStatusCoordinatorPort {
  const namespace = bindings.SERVICE_STATUS_DO;
  if (!namespace) throw new Error('SERVICE_STATUS_UNAVAILABLE');
  return namespace.get(namespace.idFromName(SERVICE_STATUS_DEFAULT_ID));
}
