/**
 * サーバー権威projection（MatchPlayerProjection）から、プロトタイプ盤面
 * （web/src/battle/BoardParts.tsx の Formation・ZoneCol・StatusBadges）が読める
 * 疑似 BattleState を組み立てるアダプタ。
 *
 * OLG-133差し戻し対応: オンライン対戦の見た目がプロトタイプのバトルUIと違う、という
 * 指摘（2026-08-07 racc）への対応。CSSだけを似せて作り直す方式は「本当に同じに見えるか」
 * を毎回目視で作り込む必要があり2回差し戻された。ここでは**同じ描画コンポーネント・
 * 同じ battle.css**を使うことで、見た目のズレをそもそも起こせないようにする。
 *
 * 制約:
 * - Formation/ZoneColはBattleState（engine）の形を要求するが、オンラインのprojectionは
 *   OLG-124の秘匿設計により「相手の手札の中身」「双方の山札の中身・並び順」を持たない。
 *   ここでは持っていない中身を勝手に埋めず、枚数ぶんの空文字列で埋める
 *   （Formation/ZoneColはどちらも zone の中身ではなく .length と .characters しか見ない）。
 * - 0番＝常にviewer（自分）、1番＝常に相手 になるよう並べ替える。BoardParts.tsx の
 *   PLAYER=0/ENEMY=1（陣形の向き）という前提に合わせるための変換で、
 *   Battle.tsx / BoardParts.tsx 自体は無改修（回帰リスクゼロ）。
 * - 未知のprinting ID（版不一致等）で盤面全体を壊さないよう、カードマスタ参照は
 *   失敗しても既定値へフォールバックする。
 */
import {
  cardByPrintingId,
  isCharAlive,
  type Attribute,
  type BattleState,
  type CharacterInstance,
  type PlayerBattle,
} from '@bravers/engine';
import type {
  MatchPlayerBoardProjection,
  MatchPlayerProjection,
  MatchProjectionPlayerIndex,
} from '@bravers/protocol';

interface CharacterMaster {
  oracleId: string;
  name: string;
  hp: number;
  attribute: Attribute[];
}

function safeCharacterMaster(printingId: string): CharacterMaster {
  try {
    const card = cardByPrintingId(printingId);
    if (card.type === 'character') {
      return { oracleId: card.oracleId, name: card.name, hp: card.hp, attribute: card.attribute };
    }
  } catch {
    /* 未知/版不一致のprinting IDは盤面を壊さず既定値で描く */
  }
  return { oracleId: printingId, name: printingId, hp: 0, attribute: [] };
}

function shimCharacters(board: MatchPlayerBoardProjection): CharacterInstance[] {
  return board.characters.map((c): CharacterInstance => {
    const master = safeCharacterMaster(c.card.printingId);
    return {
      cardId: c.card.printingId,
      oracleId: master.oracleId,
      name: master.name,
      maxHp: master.hp,
      attributes: master.attribute,
      addedAttributes: c.addedAttributes as Attribute[],
      damage: c.damage,
      equipmentCardId: c.equipment?.printingId ?? null,
    };
  });
}

/**
 * viewer自身の手札だけ中身を持たせる。判定は visibility フィールドだけに頼らず、
 * 「この板が viewer 自身のものか（位置）」も併せて見る
 * （visibleCardNames と同じ、位置的フラグで守る方式。OLG-133レビューfix対応と同じ考え方）。
 */
function shimHand(board: MatchPlayerBoardProjection, isViewerBoard: boolean): string[] {
  if (isViewerBoard && board.hand.visibility === 'private') {
    return board.hand.cards.map((c) => c.printingId);
  }
  const count = board.hand.visibility === 'private' ? board.hand.cards.length : board.hand.count;
  return new Array(Math.max(0, count)).fill('');
}

function shimPlayer(board: MatchPlayerBoardProjection, isViewerBoard: boolean): PlayerBattle {
  return {
    deck: new Array(Math.max(0, board.deckCount)).fill(''),
    hand: shimHand(board, isViewerBoard),
    trash: board.trash.map((c) => c.printingId),
    ap: new Array(Math.max(0, board.apCount)).fill(''),
    characters: shimCharacters(board),
    actorIndex: board.actorSlot,
    skillsUsedThisTurn: board.skillsUsedThisTurn,
    nextSkillCostDelta: board.nextSkillCostDelta,
    nextDrawDelta: board.nextDrawDelta,
    actorLockUntilTurn: board.actorLockUntilTurn,
    incomingDamageReduction: board.incomingDamageReduction,
    chargedThisTurn: board.chargedThisTurn,
  };
}

export function projectionToDisplayState(projection: MatchPlayerProjection): BattleState {
  const viewer = projection.viewerPlayer;
  const opponent: MatchProjectionPlayerIndex = viewer === 0 ? 1 : 0;
  const remap = (p: MatchProjectionPlayerIndex): 0 | 1 => (p === viewer ? 0 : 1);

  const players: [PlayerBattle, PlayerBattle] = [
    shimPlayer(projection.players[viewer], true),
    shimPlayer(projection.players[opponent], false),
  ];

  return {
    turn: projection.turn,
    active: remap(projection.activePlayer),
    phase: projection.phase,
    players,
    firstPlayer: remap(projection.firstPlayer),
    pendingAttack: null,
    skipRotationFor: null,
    manualFor: null,
    field: projection.field
      ? { cardId: projection.field.printingId, owner: remap(projection.field.owner) }
      : null,
    winner: projection.winner === null ? null : remap(projection.winner),
    endReason: projection.endReason,
    rngState: 0,
    effectDepth: 0,
    log: [],
    logSeq: 0,
    events: [],
    eventSeq: 0,
  };
}

/** 戦闘不能のキャラの番号（`${side}-${index}`）。サーバー確定を即描画するのでアニメ待ちは無い。 */
export function computeKoShown(state: BattleState): Set<string> {
  const shown = new Set<string>();
  (['0', '1'] as const).forEach((sideStr) => {
    const side = Number(sideStr) as 0 | 1;
    state.players[side].characters.forEach((_, i) => {
      if (!isCharAlive(state, side, i)) shown.add(`${side}-${i}`);
    });
  });
  return shown;
}
