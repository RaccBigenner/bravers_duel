import { parseMatchId, type MatchId, type MatchViewerSeat } from '@bravers/protocol';

/**
 * OLG-301: room/queue発のPvP対戦をreload後に見つけ直すための最小のclient側ヒント。
 *
 * NPC戦はSessionCoordinatorDOがsession単位で「今のactive match」をサーバー側に
 * 覚えているため、discover()のサーバー往復だけでreload後も見つかる（OLG-111〜114）。
 * PvP対戦（room/queue経由でMatchDO.startPvpBattleが起動したもの）はこのサーバー側
 * discoveryにまだ乗っていない（`/me/active-match`はnpcだけを返す）。そこでこのヒントを
 * clientのlocalStorageへ最小限だけ持ち、discover()がnpc側で何も見つけられなかった時の
 * fallbackとして使う。
 *
 * 正としない: これはあくまで「もう一度seat token発行を試す先」のヒントに過ぎない。
 * 実際に有効かどうかはサーバーのseat-token/membership検査が毎回判定する
 * （サーバー権威の一貫性は崩さない）。
 */

const HINT_KEY = 'bravers-duel:pvp-match-hint:v1';

export interface PvpMatchHint {
  matchId: MatchId;
  seat: MatchViewerSeat;
}

export interface PvpMatchHintStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function exactRecord(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const actual = Object.keys(candidate);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(candidate, key));
}

export class PvpMatchHintStorage {
  constructor(private readonly storage: PvpMatchHintStorageLike | null) {}

  read(): PvpMatchHint | null {
    try {
      const raw = this.storage?.getItem(HINT_KEY) ?? null;
      if (raw === null || raw.length > 256) return null;
      const value = JSON.parse(raw) as unknown;
      if (
        !exactRecord(value, ['matchId', 'seat']) ||
        (value.seat !== 'player-1' && value.seat !== 'player-2')
      ) {
        return null;
      }
      const matchId = parseMatchId(value.matchId);
      return matchId ? { matchId, seat: value.seat } : null;
    } catch {
      return null;
    }
  }

  write(hint: PvpMatchHint): void {
    try {
      this.storage?.setItem(HINT_KEY, JSON.stringify(hint));
    } catch {
      // Private modeやquota errorでも、現在の接続自体はmemory上の状態で継続できる。
    }
  }

  clear(): void {
    try {
      this.storage?.removeItem(HINT_KEY);
    } catch {
      // 表示上の補助状態なので失敗しても安全。
    }
  }
}
