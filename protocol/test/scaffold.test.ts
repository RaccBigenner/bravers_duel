import { describe, expect, it } from 'vitest';
import {
  BATTLE_CARD_ID_PATTERN,
  MATCH_COMMAND_ERROR_CODES,
  MATCH_COMMAND_ID_PATTERN,
  MATCH_ID_PATTERN,
  MATCH_ACTION_TYPES,
  MATCH_AUTH_OK,
  MATCH_PLAYER_PROJECTION_VERSION,
  MATCH_SEAT_TOKEN_PATTERN,
  MATCH_SPECTATOR_PROJECTION_VERSION,
  MATCH_VIEWER_EVENT_VERSION,
  MAX_MATCH_VIEWER_DELTA_BATCHES,
  MAX_MATCH_REVISION,
  PROTOCOL_SCAFFOLD,
  createSeatAuthFrame,
  parseActiveMatchResponse,
  parseBattleCardId,
  parseMatchAction,
  parseMatchCommandCandidate,
  parseMatchCommandEnvelope,
  parseMatchCommandClientFrame,
  parseMatchCommandId,
  parseMatchCommandResult,
  parseMatchId,
  parseMatchPlayerProjection,
  parseMatchReceiptResponse,
  parseMatchRevision,
  parseMatchResultResponse,
  parseMatchSeatAuthClientFrame,
  parseMatchSeatToken,
  parseMatchSeatTokenResponse,
  parseMatchServerFrame,
  parseMatchSpectatorProjection,
  parseMatchViewerEvent,
  parseMatchViewerEventBatch,
  parseMatchViewerSync,
  parseRoomCode,
  parseRoomResponse,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  ROOM_CODE_PATTERN,
  ROOM_STATES,
  serializeMatchSeatAuthClientFrame,
  DUEL_SPACE_ACTOR_KINDS,
  DUEL_SPACE_ACTOR_STATUSES,
  DUEL_SPACE_INTERACTIONS,
  parseDuelSpaceActorId,
  parseDuelSpaceResponse,
  MAX_SERVICE_STATUS_MESSAGE_LENGTH,
  SERVICE_STATUS_FEATURES,
  SERVICE_STATUS_LEVELS,
  parseServiceStatusResponse,
  parseServiceStatusUpdateInput,
  COMMUNITY_REPORT_CATEGORIES,
  parseCommunityReportCategory,
  isValidReportReceiptIdFormat,
  parseReportSubmissionInput,
  parseReportSubmissionResponse,
  MAX_REPORT_EVIDENCE_CONTEXT_MESSAGES,
  MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH,
  REPORT_SUBMISSION_TARGET_MESSAGE_BODY_MAX_LENGTH,
  REPORT_SUBMISSION_IDEMPOTENCY_KEY_PATTERN,
  isValidReportSubmissionIdempotencyKey,
  validateReportSubmission,
  CHAT_AGE_BANDS,
  CHAT_POST_KINDS,
  resolveAllowedChatPostKinds,
  CHAT_MESSAGE_RETENTION_DAYS,
  MODERATION_RECORD_RETENTION_DAYS,
  isChatMessagePastRetention,
  isModerationRecordPastRetention,
  SUPPORT_TICKET_CATEGORIES,
  SUPPORT_TICKET_KINDS,
  SUPPORT_TICKET_BODY_MAX_LENGTH,
  SUPPORT_TICKET_OPTIONAL_DIAGNOSTIC_FIELDS,
  buildSupportTicketDiagnosticSnapshot,
  isValidSupportReceiptIdFormat,
  parseSupportTicketResponse,
  validateSupportTicketSubmission,
  SUPPORT_TICKET_STATUSES,
  SUPPORT_TICKET_ADMIN_LIST_LIMIT_DEFAULT,
  SUPPORT_TICKET_ADMIN_LIST_LIMIT_MAX,
  parseSupportTicketAdminListResponse,
  parseSupportTicketAdminListInput,
  parseSupportTicketAdminStatusUpdateInput,
  SUPPORT_MESSAGE_SENDERS,
  parseSupportMessageListResponse,
  parseSupportMessageListInput,
  parseSupportMessageReplyInput,
  parseSupportTicketThreadRequest,
  parseSupportTicketPlayerReplyInput,
  type MatchAction,
  type MatchCommandEnvelope,
  type MatchCommandResult,
  type MatchPlayerProjection,
  type MatchSpectatorProjection,
  type MatchViewerEvent,
  type MatchViewerEventBatch,
  type MatchViewerSync,
} from '../src/index';

describe('@bravers/protocol scaffold', () => {
  it('OLG-126 browser recovery wireをoperationalとして公開する', () => {
    expect(PROTOCOL_SCAFFOLD).toEqual({
      version: 'OLG-126',
      operational: true,
    });
  });

  it('seat token responseとauth/resume wireをbrowser向けに安全に構築する', () => {
    const seatTokenText = 'A'.repeat(43);
    const seatToken = parseMatchSeatToken(seatTokenText);
    if (!seatToken) throw new Error('Expected canonical seat token');
    const response = {
      seatToken,
      expiresAt: '2026-08-02T03:45:12.345Z',
    };

    expect(MATCH_AUTH_OK).toBe('auth_ok');
    expect(MATCH_SEAT_TOKEN_PATTERN.test(seatTokenText)).toBe(true);
    expect(parseMatchSeatTokenResponse(response)).toEqual(response);

    const frame = createSeatAuthFrame(seatToken, 0);
    expect(frame).toEqual({
      type: 'auth',
      seatToken,
      resume: {
        projectionVersion: MATCH_PLAYER_PROJECTION_VERSION,
        viewerEventVersion: MATCH_VIEWER_EVENT_VERSION,
        lastEventSequence: 0,
      },
    });
    expect(Object.isFrozen(frame)).toBe(true);
    expect(Object.isFrozen(frame?.resume)).toBe(true);

    const serialized = serializeMatchSeatAuthClientFrame(frame);
    expect(serialized).toBe(JSON.stringify({
      type: 'auth',
      seatToken,
      resume: {
        projectionVersion: MATCH_PLAYER_PROJECTION_VERSION,
        viewerEventVersion: MATCH_VIEWER_EVENT_VERSION,
        lastEventSequence: 0,
      },
    }));
    expect(parseMatchSeatAuthClientFrame(JSON.parse(serialized!))).toEqual(frame);
  });

  it('seat token/auth wireはnon-canonical token・余分key・不正cursorを拒否する', () => {
    const seatToken = 'A'.repeat(43);
    const resume = {
      projectionVersion: MATCH_PLAYER_PROJECTION_VERSION,
      viewerEventVersion: MATCH_VIEWER_EVENT_VERSION,
      lastEventSequence: Number.MAX_SAFE_INTEGER,
    };
    expect(createSeatAuthFrame(seatToken, Number.MAX_SAFE_INTEGER)?.resume).toEqual(resume);

    for (const invalidToken of [
      '',
      'A'.repeat(42),
      `${'A'.repeat(42)}B`,
      `${'A'.repeat(42)}=`,
    ]) {
      expect(parseMatchSeatToken(invalidToken), invalidToken).toBeNull();
      expect(createSeatAuthFrame(invalidToken, 0), invalidToken).toBeNull();
    }
    for (const invalidSequence of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '0', null]) {
      expect(createSeatAuthFrame(seatToken, invalidSequence), String(invalidSequence)).toBeNull();
    }
    for (const invalidFrame of [
      { type: 'auth', seatToken, resume: null },
      { type: 'auth', seatToken, extra: true },
      { type: 'auth', seatToken, resume: { ...resume, projectionVersion: 1 } },
      { type: 'auth', seatToken, resume: { ...resume, viewerEventVersion: 2 } },
      { type: 'auth', seatToken, resume: { ...resume, extra: true } },
      { type: 'auth', seatToken, resume: { ...resume, lastEventSequence: -1 } },
    ]) {
      expect(parseMatchSeatAuthClientFrame(invalidFrame), JSON.stringify(invalidFrame)).toBeNull();
    }
    expect(serializeMatchSeatAuthClientFrame({
      type: 'auth',
      seatToken,
      resume: { ...resume, extra: true },
    })).toBeNull();
    expect(serializeMatchSeatAuthClientFrame({
      type: 'auth',
      seatToken,
      resume,
      extra: true,
    })).toBeNull();

    expect(parseMatchSeatAuthClientFrame({ type: 'auth', seatToken })).toEqual({
      type: 'auth',
      seatToken,
      resume: null,
    });
    expect(serializeMatchSeatAuthClientFrame(
      parseMatchSeatAuthClientFrame({ type: 'auth', seatToken }),
    )).toBe(JSON.stringify({ type: 'auth', seatToken }));
  });

  it('seat token responseはexact keyとcanonical UTC expiryだけを受理する', () => {
    const response = {
      seatToken: 'A'.repeat(43),
      expiresAt: '2026-08-02T03:45:12.345Z',
    };
    for (const invalid of [
      { ...response, extra: true },
      { ...response, seatToken: `${'A'.repeat(42)}B` },
      { ...response, expiresAt: '2026-08-02T03:45:12Z' },
      { ...response, expiresAt: '2026-08-02T12:45:12.345+09:00' },
      { ...response, expiresAt: '2026-02-30T03:45:12.345Z' },
      { ...response, expiresAt: 0 },
    ]) {
      expect(parseMatchSeatTokenResponse(invalid), JSON.stringify(invalid)).toBeNull();
    }
  });

  it('OLG-123のaction種別を固定し、card actionはbattleCardIdを要求する', () => {
    expect(MATCH_ACTION_TYPES).toEqual([
      'playSkill',
      'playCharacter',
      'playEquipment',
      'playField',
      'turnStartAbility',
      'skipTurnStart',
      'endPlay',
      'playGuard',
      'pass',
      'charge',
      'endTurn',
    ]);

    const battleCardId = parseBattleCardId('bc_00112233445566778899aabbccddeeff');
    if (!battleCardId) throw new Error('Expected test battleCardId');
    const cardActions = [
      { type: 'playSkill', battleCardId },
      { type: 'playCharacter', battleCardId },
      { type: 'playEquipment', battleCardId, targetCharacterSlot: 1 },
      { type: 'playField', battleCardId },
      { type: 'playGuard', battleCardId },
      { type: 'charge', battleCardId },
    ] as const satisfies readonly MatchAction[];
    const action = cardActions[2];
    expect(action.battleCardId).toMatch(/^bc_[0-9a-f]{32}$/);
    expect('handIndex' in action).toBe(false);

    // @ts-expect-error clientのhandIndexはprotocol actionに存在しない
    const legacy: MatchAction = { type: 'charge', handIndex: 0 };
    // @ts-expect-error cardを使わない枝へbattleCardIdを付けない
    const extraCard: MatchAction = { type: 'endTurn', battleCardId };
    expect(legacy).toBeTruthy();
    expect(extraCard).toBeTruthy();
  });

  it('battleCardIdはlowercase 128-bit形式だけを受理する', () => {
    const valid = 'bc_00112233445566778899aabbccddeeff';
    expect(BATTLE_CARD_ID_PATTERN.test(valid)).toBe(true);
    expect(parseBattleCardId(valid)).toBe(valid);
    for (const invalid of [
      '',
      'bc_',
      `bc_${'0'.repeat(31)}`,
      `bc_${'0'.repeat(33)}`,
      `bc_${'A'.repeat(32)}`,
      `bc_${'g'.repeat(32)}`,
      '00112233445566778899aabbccddeeff',
      '01890f24-7f5f-7cc4-98ab-001122334455',
      null,
      1,
    ]) {
      expect(parseBattleCardId(invalid), String(invalid)).toBeNull();
    }
  });

  it('MatchActionの11枝をruntimeでもexact decodeする', () => {
    const battleCardId = parseBattleCardId('bc_00112233445566778899aabbccddeeff');
    if (!battleCardId) throw new Error('Expected test battleCardId');
    const actions = [
      {
        type: 'playSkill',
        battleCardId,
        healTargetSlot: 0,
        targetSlot: 1,
        usingCharacterSlot: 2,
      },
      { type: 'playCharacter', battleCardId },
      { type: 'playEquipment', battleCardId, targetCharacterSlot: 0 },
      { type: 'playField', battleCardId },
      { type: 'turnStartAbility', characterSlot: 0 },
      { type: 'skipTurnStart' },
      { type: 'endPlay' },
      { type: 'playGuard', battleCardId },
      { type: 'pass' },
      { type: 'charge', battleCardId },
      { type: 'endTurn' },
    ] as const satisfies readonly MatchAction[];
    for (const action of actions) expect(parseMatchAction(action)).toEqual(action);

    for (const invalid of [
      null,
      [],
      { type: 'unknown' },
      { type: 'charge', handIndex: 0 },
      { type: 'charge', battleCardId, extra: true },
      { type: 'playEquipment', battleCardId, targetCharacterSlot: -1 },
      { type: 'playEquipment', battleCardId, targetCharacterSlot: 0.5 },
      { type: 'playSkill', battleCardId, targetSlot: undefined },
      Object.assign(Object.create({ inherited: true }), { type: 'endTurn' }),
    ]) {
      expect(parseMatchAction(invalid), JSON.stringify(invalid)).toBeNull();
    }
  });

  it('match/command IDとrevisionの境界を固定する', () => {
    expect(MATCH_ID_PATTERN.test('npc-001_test')).toBe(true);
    expect(parseMatchId('a')).toBe('a');
    expect(parseMatchId('a'.repeat(64))).toBe('a'.repeat(64));
    for (const invalid of ['', 'a'.repeat(65), 'match/1', '対戦', null]) {
      expect(parseMatchId(invalid), String(invalid)).toBeNull();
    }

    const commandId = 'cmd_00112233445566778899aabbccddeeff';
    expect(MATCH_COMMAND_ID_PATTERN.test(commandId)).toBe(true);
    expect(parseMatchCommandId(commandId)).toBe(commandId);
    for (const invalid of [
      '',
      'cmd_',
      `cmd_${'0'.repeat(31)}`,
      `cmd_${'0'.repeat(33)}`,
      `cmd_${'A'.repeat(32)}`,
      `cmd_${'g'.repeat(32)}`,
      '00112233445566778899aabbccddeeff',
      '00112233-4455-4677-8899-aabbccddeeff',
      ` ${commandId}`,
      null,
    ]) {
      expect(parseMatchCommandId(invalid), String(invalid)).toBeNull();
    }

    expect(parseMatchRevision(0)).toBe(0);
    expect(parseMatchRevision(MAX_MATCH_REVISION)).toBe(MAX_MATCH_REVISION);
    for (const invalid of [
      -1,
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER,
      '0',
      0n,
    ]) {
      expect(parseMatchRevision(invalid), String(invalid)).toBeNull();
    }
  });

  it('OLG-122 envelopeをheader候補とexact actionの二段でdecodeする', () => {
    const matchId = parseMatchId('npc-00112233-4455-4677-8899-aabbccddeeff');
    const commandId = parseMatchCommandId('cmd_00112233445566778899aabbccddeeff');
    const expectedRevision = parseMatchRevision(0);
    const battleCardId = parseBattleCardId('bc_ffeeddccbbaa99887766554433221100');
    if (!matchId || !commandId || expectedRevision === null || !battleCardId) {
      throw new Error('Expected valid command fixtures');
    }
    const envelope = {
      matchId,
      commandId,
      expectedRevision,
      action: { type: 'charge', battleCardId },
    } as const satisfies MatchCommandEnvelope;
    expect(parseMatchCommandCandidate(envelope)).toEqual(envelope);
    expect(parseMatchCommandEnvelope(envelope)).toEqual(envelope);

    const malformedAction = {
      ...envelope,
      action: { type: 'charge', handIndex: 0 },
    };
    expect(parseMatchCommandCandidate(malformedAction)).toEqual(malformedAction);
    expect(parseMatchCommandEnvelope(malformedAction)).toBeNull();
    for (const invalid of [
      { ...envelope, unexpected: true },
      { commandId, expectedRevision, action: envelope.action },
      { ...envelope, expectedRevision: -1 },
      { ...envelope, commandId: 'cmd_invalid' },
      null,
      [],
    ]) {
      expect(parseMatchCommandCandidate(invalid), JSON.stringify(invalid)).toBeNull();
      expect(parseMatchCommandEnvelope(invalid), JSON.stringify(invalid)).toBeNull();
    }

    // @ts-expect-error top-level余剰keyはprotocol commandに存在しない
    const extra: MatchCommandEnvelope = { ...envelope, unexpected: true };
    const rawRevision: MatchCommandEnvelope = {
      ...envelope,
      // @ts-expect-error expectedRevisionはnumber一般でなく検証済みMatchRevision
      expectedRevision: 0,
    };
    expect(extra).toBeTruthy();
    expect(rawRevision).toBeTruthy();
  });

  it('command receiptはerrorごとのexact fieldとackだけに固定する', () => {
    expect(MATCH_COMMAND_ERROR_CODES).toEqual([
      'MATCH_COMMAND_ID_CONFLICT',
      'MATCH_REVISION_MISMATCH',
      'MATCH_ACTION_INVALID',
      'MATCH_ALREADY_TERMINAL',
    ]);
    const matchId = parseMatchId('match_1');
    const commandId = parseMatchCommandId('cmd_00112233445566778899aabbccddeeff');
    const baseRevision = parseMatchRevision(0);
    const revision = parseMatchRevision(1);
    if (!matchId || !commandId || baseRevision === null || revision === null) {
      throw new Error('Expected valid result fixtures');
    }
    const accepted = {
      type: 'matchCommandResult',
      state: 'accepted',
      matchId,
      commandId,
      baseRevision,
      revision,
    } as const satisfies MatchCommandResult;
    const mismatch = {
      type: 'matchCommandResult',
      state: 'rejected',
      matchId,
      commandId,
      errorCode: 'MATCH_REVISION_MISMATCH',
      revision,
      relation: 'stale',
    } as const satisfies MatchCommandResult;
    const invalidAction = {
      type: 'matchCommandResult',
      state: 'rejected',
      matchId,
      commandId,
      errorCode: 'MATCH_ACTION_INVALID',
      revision,
    } as const satisfies MatchCommandResult;
    const terminal = {
      type: 'matchCommandResult',
      state: 'rejected',
      matchId,
      commandId,
      errorCode: 'MATCH_ALREADY_TERMINAL',
      revision,
    } as const satisfies MatchCommandResult;
    const conflict = {
      type: 'matchCommandResult',
      state: 'rejected',
      matchId,
      commandId,
      errorCode: 'MATCH_COMMAND_ID_CONFLICT',
      originalRevision: revision,
    } as const satisfies MatchCommandResult;

    expect(accepted).toEqual({
      type: 'matchCommandResult',
      state: 'accepted',
      matchId: 'match_1',
      commandId: 'cmd_00112233445566778899aabbccddeeff',
      baseRevision: 0,
      revision: 1,
    });
    expect(mismatch).toMatchObject({ relation: 'stale', revision: 1 });
    expect(invalidAction).not.toHaveProperty('relation');
    expect(terminal).not.toHaveProperty('relation');
    expect(conflict).toMatchObject({ originalRevision: 1 });
    expect(conflict).not.toHaveProperty('revision');
    expect('transition' in accepted).toBe(false);
    expect('snapshot' in accepted).toBe(false);

    for (const receipt of [accepted, mismatch, invalidAction, terminal, conflict]) {
      expect(parseMatchCommandResult(receipt)).toEqual(receipt);
    }
    for (const invalid of [
      { ...accepted, revision: 2 },
      { ...accepted, transition: {} },
      { ...mismatch, relation: 'current' },
      { ...mismatch, relation: undefined },
      { ...invalidAction, relation: 'ahead' },
      { ...terminal, errorCode: 'MATCH_UNKNOWN' },
      { ...conflict, revision: 1 },
      { ...conflict, originalRevision: -1 },
      null,
      [],
    ]) {
      expect(parseMatchCommandResult(invalid), JSON.stringify(invalid)).toBeNull();
    }

    // @ts-expect-error revision mismatchにはstale/aheadが必須
    const missingRelation: MatchCommandResult = {
      type: 'matchCommandResult',
      state: 'rejected',
      matchId,
      commandId,
      errorCode: 'MATCH_REVISION_MISMATCH',
      revision,
    };
    const invalidActionRelation: MatchCommandResult = {
      type: 'matchCommandResult',
      state: 'rejected',
      matchId,
      commandId,
      errorCode: 'MATCH_ACTION_INVALID',
      revision,
      // @ts-expect-error action rejectへrevision relationを付けない
      relation: 'ahead',
    };
    const conflictRevision: MatchCommandResult = {
      type: 'matchCommandResult',
      state: 'rejected',
      matchId,
      commandId,
      errorCode: 'MATCH_COMMAND_ID_CONFLICT',
      // @ts-expect-error ID conflictはrevisionでなくoriginalRevisionだけを返す
      revision,
    };
    expect(missingRelation).toBeTruthy();
    expect(invalidActionRelation).toBeTruthy();
    expect(conflictRevision).toBeTruthy();
  });

  it('viewer eventは公開allowlistの各枝をexact decodeする', () => {
    expect(MATCH_VIEWER_EVENT_VERSION).toBe(1);
    const events = [
      { type: 'battleStarted', firstPlayer: 0 },
      { type: 'bonusCharge', player: 1, count: 1 },
      { type: 'turnStarted', turn: 2, player: 0 },
      { type: 'cardsDrawn', player: 0, count: 2 },
      { type: 'cardsCharged', player: 1, source: 'hand', count: 1 },
      { type: 'cardsDiscarded', player: 0, count: 1 },
      { type: 'cardsMilled', player: 1, count: 3 },
      { type: 'apDiscarded', player: 0, count: 1 },
      { type: 'trashReturnedToDeck', player: 1, count: 2 },
      { type: 'skillPlayed', player: 0, characterSlot: 0, printingId: 'S-001' },
      { type: 'characterPlayed', player: 1, printingId: 'C-001' },
      { type: 'cardCastFromDeck', player: 0, characterSlot: 1, printingId: 'S-002' },
      {
        type: 'attackDeclared',
        player: 0,
        characterSlot: 0,
        printingId: 'S-003',
        value: 3,
        noGuard: false,
      },
      {
        type: 'guardPlayed',
        player: 1,
        characterSlot: 0,
        printingId: 'G-001',
        before: 3,
        after: 1,
      },
      {
        type: 'equipmentPlayed',
        player: 0,
        characterSlot: 0,
        printingId: 'E-001',
        removedPrintingId: 'E-000',
      },
      { type: 'equipmentDestroyed', player: 1, characterSlot: 0, printingId: 'E-002' },
      { type: 'fieldPlayed', player: 0, printingId: 'F-001', replacedPrintingId: 'F-000' },
      { type: 'powerChanged', player: 0, characterSlot: 0, amount: 2, total: 5 },
      { type: 'guardBoosted', player: 1, amount: 1, remaining: 2 },
      {
        type: 'damageTaken',
        player: 1,
        characterSlot: 0,
        amount: 2,
        hpLeft: 1,
        sourcePrintingId: 'S-003',
      },
      { type: 'standbyImmune', player: 1, characterSlot: 1 },
      { type: 'healed', player: 0, characterSlot: 0, amount: 1 },
      { type: 'characterKnockedOut', player: 1, characterSlot: 0 },
      { type: 'characterRevived', player: 1, characterSlot: 0, hp: 1 },
      { type: 'actorChanged', player: 0, characterSlot: 1, forced: true },
      { type: 'actorLocked', player: 1, untilTurn: 3 },
      { type: 'actorUnlocked', player: 0 },
      { type: 'actorLockBlocked', player: 1 },
      { type: 'deckOut', player: 1 },
      {
        type: 'matchEnded',
        result: { state: 'finished', winner: 0, reason: 'wipeout' },
      },
    ] as const satisfies readonly MatchViewerEvent[];
    for (const event of events) expect(parseMatchViewerEvent(event)).toEqual(event);

    for (const hiddenOrInvalid of [
      { type: 'cardsCharged', player: 1, source: 'hand', count: 1, cardId: 'hidden' },
      { type: 'cardsCharged', player: 0, source: 'hand', count: 1, apGained: 2 },
      { type: 'skillPlayed', player: 0, characterSlot: 0, printingId: 'S-001', label: 'secret' },
      { type: 'info', text: 'free form' },
      { type: 'abilityTriggered', label: 'free form', player: 0 },
      { type: 'chargeHand', player: 1, cardId: 'hidden', ap: 2 },
      { type: 'cardsDrawn', player: 2, count: 1 },
      { type: 'cardsDrawn', player: 0, count: -1 },
      { type: 'matchEnded', result: { state: 'finished', winner: 0, reason: 'secret' } },
    ]) {
      expect(parseMatchViewerEvent(hiddenOrInvalid), JSON.stringify(hiddenOrInvalid)).toBeNull();
    }
  });

  it('viewer event batchとsyncは連続sequenceとexact fieldを強制する', () => {
    const first: MatchViewerEventBatch = {
      sequence: 1,
      events: [{ type: 'battleStarted', firstPlayer: 0 }],
    };
    const second: MatchViewerEventBatch = {
      sequence: 2,
      events: [{ type: 'cardsDrawn', player: 0, count: 1 }],
    };
    expect(parseMatchViewerEventBatch(first)).toEqual(first);
    expect(parseMatchViewerEventBatch({ ...first, extra: true })).toBeNull();
    expect(parseMatchViewerEventBatch({ ...first, sequence: 0 })).toBeNull();
    expect(parseMatchViewerEventBatch({ ...first, events: [] })).toEqual({
      ...first,
      events: [],
    });

    const delta = {
      type: 'matchViewerSync',
      mode: 'delta',
      afterEventSequence: 0,
      batches: [first, second],
    } as const satisfies MatchViewerSync;
    expect(parseMatchViewerSync(delta)).toEqual(delta);
    expect(parseMatchViewerSync({ ...delta, batches: [{ ...first, sequence: 2 }] })).toBeNull();
    expect(parseMatchViewerSync({ ...delta, batches: [first, { ...second, sequence: 3 }] })).toBeNull();
    expect(parseMatchViewerSync({ ...delta, extra: true })).toBeNull();
    expect(parseMatchViewerSync({
      type: 'matchViewerSync',
      mode: 'delta',
      afterEventSequence: 2,
      batches: [],
    })).toEqual({
      type: 'matchViewerSync',
      mode: 'delta',
      afterEventSequence: 2,
      batches: [],
    });
    expect(parseMatchViewerSync({
      type: 'matchViewerSync',
      mode: 'delta',
      afterEventSequence: 0,
      batches: Array.from(
        { length: MAX_MATCH_VIEWER_DELTA_BATCHES + 1 },
        (_, index) => ({ sequence: index + 1, events: [] }),
      ),
    })).toBeNull();
    for (const reason of ['initial', 'cursor_gap', 'cursor_ahead', 'delta_too_large'] as const) {
      const snapshot = {
        type: 'matchViewerSync',
        mode: 'snapshot',
        reason,
        eventSequence: 2,
      } as const satisfies MatchViewerSync;
      expect(parseMatchViewerSync(snapshot)).toEqual(snapshot);
    }
    expect(parseMatchViewerSync({
      type: 'matchViewerSync',
      mode: 'snapshot',
      reason: 'unknown',
      eventSequence: 2,
    })).toBeNull();
  });

  it('OLG-126 projectionとclient/server frameをnested exact decodeする', () => {
    const matchId = parseMatchId('match_projection');
    const revision = parseMatchRevision(1);
    const commandId = parseMatchCommandId('cmd_00112233445566778899aabbccddeeff');
    const ownHandId = parseBattleCardId('bc_00112233445566778899aabbccddeeff');
    const ownCharacterId = parseBattleCardId('bc_11112222333344445555666677778888');
    const enemyCharacterId = parseBattleCardId('bc_9999aaaabbbbccccddddeeeeffff0000');
    if (!matchId || revision === null || !commandId || !ownHandId || !ownCharacterId || !enemyCharacterId) {
      throw new Error('Expected valid projection fixtures');
    }
    const projection = {
      type: 'matchPlayerProjection',
      projectionVersion: MATCH_PLAYER_PROJECTION_VERSION,
      matchId,
      viewerSeat: 'player-1',
      viewerPlayer: 0,
      revision,
      viewerEventVersion: MATCH_VIEWER_EVENT_VERSION,
      eventSequence: 3,
      contentVersion: 'content-test',
      formatVersionId: 'standard@1',
      turn: 1,
      activePlayer: 0,
      phase: 'play',
      firstPlayer: 0,
      pendingAttack: null,
      field: null,
      players: [
        {
          player: 0,
          deckCount: 34,
          hand: {
            visibility: 'private',
            cards: [{ battleCardId: ownHandId, printingId: 'B-001' }],
          },
          trash: [],
          apCount: 1,
          characters: [{
            card: { battleCardId: ownCharacterId, printingId: 'C-001' },
            damage: 0,
            addedAttributes: [],
            equipment: null,
          }],
          actorSlot: 0,
          skillsUsedThisTurn: 0,
          nextSkillCostDelta: 0,
          nextDrawDelta: 0,
          actorLockUntilTurn: 0,
          incomingDamageReduction: null,
          chargedThisTurn: 0,
        },
        {
          player: 1,
          deckCount: 35,
          hand: { visibility: 'hidden', count: 4 },
          trash: [],
          apCount: 0,
          characters: [{
            card: { battleCardId: enemyCharacterId, printingId: 'C-002' },
            damage: 1,
            addedAttributes: [],
            equipment: null,
          }],
          actorSlot: 0,
          skillsUsedThisTurn: 0,
          nextSkillCostDelta: 0,
          nextDrawDelta: 0,
          actorLockUntilTurn: 0,
          incomingDamageReduction: null,
          chargedThisTurn: 0,
        },
      ],
      winner: null,
      endReason: null,
      terminal: null,
      legalActions: [{ type: 'charge', battleCardId: ownHandId }, { type: 'endPlay' }],
    } as const satisfies MatchPlayerProjection;
    expect(parseMatchPlayerProjection(projection)).toEqual(projection);
    expect(JSON.stringify(projection)).not.toContain('seed');
    expect(JSON.stringify(projection)).not.toContain('rngState');

    const commandFrame = {
      type: 'matchCommand',
      command: {
        matchId,
        commandId,
        expectedRevision: revision,
        action: { type: 'charge', battleCardId: ownHandId },
      },
    } as const;
    expect(parseMatchCommandClientFrame(commandFrame)).toEqual(commandFrame);
    expect(parseMatchCommandClientFrame({ ...commandFrame, extra: true })).toBeNull();

    const receipt = {
      type: 'matchCommandResult',
      state: 'rejected',
      matchId,
      commandId,
      errorCode: 'MATCH_ACTION_INVALID',
      revision,
    } as const satisfies MatchCommandResult;
    const sync = {
      type: 'matchViewerSync',
      mode: 'snapshot',
      reason: 'initial',
      eventSequence: projection.eventSequence,
    } as const satisfies MatchViewerSync;
    const update = { type: 'matchCommandUpdate', receipt, projection, sync } as const;
    expect(parseMatchServerFrame(update)).toEqual(update);
    expect(parseMatchServerFrame({ type: 'matchProjection', projection, sync })).toEqual({
      type: 'matchProjection',
      projection,
      sync,
    });
    expect(parseMatchServerFrame({ type: 'matchProjection', projection })).toBeNull();
    expect(parseMatchServerFrame({ ...update, lifecycle: 'active' })).toBeNull();
    expect(parseMatchServerFrame({
      ...update,
      projection: { ...projection, revision: 0 },
    })).toBeNull();

    expect(parseMatchPlayerProjection({ ...projection, seed: 123 })).toBeNull();
    expect(parseMatchPlayerProjection({ ...projection, viewerEventVersion: 2 })).toBeNull();
    expect(parseMatchServerFrame({
      type: 'matchProjection',
      projection,
      sync: { ...sync, eventSequence: 2 },
    })).toBeNull();
    const deltaSync = {
      type: 'matchViewerSync',
      mode: 'delta',
      afterEventSequence: 1,
      batches: [
        { sequence: 2, events: [{ type: 'cardsDrawn', player: 0, count: 1 }] },
        { sequence: 3, events: [{ type: 'turnStarted', turn: 1, player: 0 }] },
      ],
    } as const satisfies MatchViewerSync;
    expect(parseMatchServerFrame({ type: 'matchProjection', projection, sync: deltaSync }))
      .toEqual({ type: 'matchProjection', projection, sync: deltaSync });
    expect(parseMatchServerFrame({
      type: 'matchProjection',
      projection,
      sync: { ...deltaSync, batches: deltaSync.batches.slice(0, 1) },
    })).toBeNull();
    expect(parseMatchPlayerProjection({
      ...projection,
      viewerPlayer: 1,
      players: [
        { ...projection.players[0], hand: { visibility: 'hidden', count: 1 } },
        { ...projection.players[1], hand: { visibility: 'private', cards: [] } },
      ],
      legalActions: [],
    })).toBeNull();
    expect(parseMatchPlayerProjection({
      ...projection,
      players: [
        projection.players[0],
        { ...projection.players[1], hand: { visibility: 'private', cards: [] } },
      ],
    })).toBeNull();
    const foreignId = parseBattleCardId('bc_ffffffffffffffffffffffffffffffff');
    if (!foreignId) throw new Error('Expected foreign ID');
    expect(parseMatchPlayerProjection({
      ...projection,
      legalActions: [{ type: 'charge', battleCardId: foreignId }],
    })).toBeNull();
    expect(parseMatchPlayerProjection({
      ...projection,
      activePlayer: 1,
    })).toBeNull();
    expect(parseMatchPlayerProjection({
      ...projection,
      activePlayer: 1,
      phase: 'guard',
    })).toEqual({ ...projection, activePlayer: 1, phase: 'guard' });
    expect(parseMatchPlayerProjection({
      ...projection,
      terminal: { state: 'cancelled', winner: null, reason: 'server_cancelled' },
    })).toBeNull();
    expect(parseMatchPlayerProjection({
      ...projection,
      winner: 0,
      endReason: 'wipeout',
    })).toBeNull();
    expect(parseMatchPlayerProjection({
      ...projection,
      phase: 'finished',
      winner: 1,
      endReason: 'wipeout',
      terminal: { state: 'abandoned', winner: 1, reason: 'player_abandoned' },
      legalActions: [],
    })).toBeNull();
  });

  it('OLG-305 観戦者projectionはbattleCardId/viewerSeat/legalActionsを持てずnested exact decodeする', () => {
    const matchId = parseMatchId('match_spectator');
    const revision = parseMatchRevision(1);
    if (!matchId || revision === null) throw new Error('Expected valid projection fixtures');
    const spectatorProjection = {
      type: 'matchSpectatorProjection',
      projectionVersion: MATCH_SPECTATOR_PROJECTION_VERSION,
      matchId,
      revision,
      viewerEventVersion: MATCH_VIEWER_EVENT_VERSION,
      eventSequence: 3,
      contentVersion: 'content-test',
      formatVersionId: 'standard@1',
      turn: 1,
      activePlayer: 0,
      phase: 'play',
      firstPlayer: 0,
      pendingAttack: null,
      field: null,
      players: [
        {
          player: 0,
          deckCount: 34,
          hand: { visibility: 'hidden', count: 3 },
          trash: [],
          apCount: 1,
          characters: [{
            card: { printingId: 'C-001' },
            damage: 0,
            addedAttributes: [],
            equipment: null,
          }],
          actorSlot: 0,
          skillsUsedThisTurn: 0,
          nextSkillCostDelta: 0,
          nextDrawDelta: 0,
          actorLockUntilTurn: 0,
          incomingDamageReduction: null,
          chargedThisTurn: 0,
        },
        {
          player: 1,
          deckCount: 35,
          hand: { visibility: 'hidden', count: 4 },
          trash: [],
          apCount: 0,
          characters: [{
            card: { printingId: 'C-002' },
            damage: 1,
            addedAttributes: [],
            equipment: null,
          }],
          actorSlot: 0,
          skillsUsedThisTurn: 0,
          nextSkillCostDelta: 0,
          nextDrawDelta: 0,
          actorLockUntilTurn: 0,
          incomingDamageReduction: null,
          chargedThisTurn: 0,
        },
      ],
      winner: null,
      endReason: null,
      terminal: null,
    } as const satisfies MatchSpectatorProjection;
    expect(parseMatchSpectatorProjection(spectatorProjection)).toEqual(spectatorProjection);
    const encoded = JSON.stringify(spectatorProjection);
    expect(encoded).not.toContain('battleCardId');
    expect(encoded).not.toContain('viewerSeat');
    expect(encoded).not.toContain('legalActions');
    expect(encoded).not.toContain('seed');
    expect(encoded).not.toContain('rngState');

    // player projection由来のkey（viewerSeat/legalActions/private hand）は一切受理しない。
    expect(parseMatchSpectatorProjection({ ...spectatorProjection, viewerSeat: 'player-1' }))
      .toBeNull();
    expect(parseMatchSpectatorProjection({ ...spectatorProjection, legalActions: [] }))
      .toBeNull();
    expect(parseMatchSpectatorProjection({
      ...spectatorProjection,
      players: [
        {
          ...spectatorProjection.players[0],
          hand: { visibility: 'private', cards: [] },
        },
        spectatorProjection.players[1],
      ],
    })).toBeNull();
    const foreignBattleCardId = 'bc_ffffffffffffffffffffffffffffffff';
    expect(parseMatchSpectatorProjection({
      ...spectatorProjection,
      players: [
        {
          ...spectatorProjection.players[0],
          characters: [{
            card: { battleCardId: foreignBattleCardId, printingId: 'C-001' },
            damage: 0,
            addedAttributes: [],
            equipment: null,
          }],
        },
        spectatorProjection.players[1],
      ],
    })).toBeNull();
    expect(parseMatchSpectatorProjection({ ...spectatorProjection, seed: 123 })).toBeNull();
    // terminalがnullのままwinner/endReasonだけ埋まるのは不整合として拒否する。
    expect(parseMatchSpectatorProjection({
      ...spectatorProjection,
      winner: 0,
      endReason: 'wipeout',
    })).toBeNull();
    expect(parseMatchSpectatorProjection({
      ...spectatorProjection,
      phase: 'finished',
      winner: 1,
      endReason: 'wipeout',
      terminal: { state: 'finished', winner: 1, reason: 'wipeout' },
    })).toEqual({
      ...spectatorProjection,
      phase: 'finished',
      winner: 1,
      endReason: 'wipeout',
      terminal: { state: 'finished', winner: 1, reason: 'wipeout' },
    });
  });

  it('active-match/receipt/result HTTP DTOをnested exact decodeする', () => {
    const matchId = parseMatchId('npc-http-recovery');
    const otherMatchId = parseMatchId('npc-other');
    const commandId = parseMatchCommandId('cmd_00112233445566778899aabbccddeeff');
    const revision = parseMatchRevision(1);
    if (!matchId || !otherMatchId || !commandId || revision === null) {
      throw new Error('Expected valid HTTP fixtures');
    }
    const active = {
      type: 'activeMatch',
      match: { kind: 'npc', matchId, seat: 'player-1', state: 'active' },
    } as const;
    expect(parseActiveMatchResponse(active)).toEqual(active);
    expect(parseActiveMatchResponse({ type: 'activeMatch', match: null })).toEqual({
      type: 'activeMatch',
      match: null,
    });
    for (const invalid of [
      { ...active, extra: true },
      { ...active, match: { ...active.match, extra: true } },
      { ...active, match: { ...active.match, kind: 'pvp' } },
      { ...active, match: { ...active.match, seat: 'player-2' } },
      { ...active, match: { ...active.match, state: 'finished' } },
    ]) {
      expect(parseActiveMatchResponse(invalid), JSON.stringify(invalid)).toBeNull();
    }

    const receipt = {
      type: 'matchCommandResult',
      state: 'rejected',
      matchId,
      commandId,
      errorCode: 'MATCH_ACTION_INVALID',
      revision,
    } as const satisfies MatchCommandResult;
    const receiptResponse = { type: 'matchReceipt', matchId, receipt } as const;
    expect(parseMatchReceiptResponse(receiptResponse)).toEqual(receiptResponse);
    expect(parseMatchReceiptResponse({ ...receiptResponse, receipt: null })).toEqual({
      ...receiptResponse,
      receipt: null,
    });
    expect(parseMatchReceiptResponse({ ...receiptResponse, extra: true })).toBeNull();
    expect(parseMatchReceiptResponse({
      ...receiptResponse,
      receipt: { ...receipt, matchId: otherMatchId },
    })).toBeNull();
    expect(parseMatchReceiptResponse({ ...receiptResponse, receipt: { ...receipt, seed: 1 } }))
      .toBeNull();

    const result = { state: 'finished', winner: 0, reason: 'wipeout' } as const;
    const resultResponse = { type: 'matchResult', matchId, result } as const;
    expect(parseMatchResultResponse(resultResponse)).toEqual(resultResponse);
    expect(parseMatchResultResponse({ ...resultResponse, result: null })).toEqual({
      ...resultResponse,
      result: null,
    });
    expect(parseMatchResultResponse({ ...resultResponse, extra: true })).toBeNull();
    expect(parseMatchResultResponse({
      ...resultResponse,
      result: { ...result, finalStateHash: 'hidden' },
    })).toBeNull();
  });

  it('OLG-300 room codeとroom response DTOをexact decodeする', () => {
    expect(ROOM_CODE_ALPHABET).toBe('ABCDEFGHJKMNPQRSTUVWXYZ23456789');
    expect(ROOM_CODE_LENGTH).toBe(6);
    for (const excluded of ['I', 'L', 'O', '0', '1']) {
      expect(ROOM_CODE_ALPHABET.includes(excluded)).toBe(false);
    }
    expect(parseRoomCode('ABCDEF')).toBe('ABCDEF');
    for (const invalid of ['ABCDE', 'ABCDEFG', 'abcdef', 'AB0DEF', '', null, 42]) {
      expect(parseRoomCode(invalid), JSON.stringify(invalid)).toBeNull();
    }
    expect(ROOM_CODE_PATTERN.test('ABCDEF')).toBe(true);
    expect(ROOM_STATES).toEqual([
      'waiting_for_guest',
      'waiting_for_ready',
      'starting',
      'expired',
    ]);

    const matchId = parseMatchId('pvp-room-response');
    if (!matchId) throw new Error('Expected valid matchId fixture');
    const waiting = {
      type: 'room',
      viewerSeat: 'host',
      room: {
        code: parseRoomCode('ABCDEF')!,
        state: 'waiting_for_guest',
        hostReady: false,
        guestReady: false,
        matchId: null,
      },
    } as const;
    expect(parseRoomResponse(waiting)).toEqual(waiting);

    const starting = {
      type: 'room',
      viewerSeat: 'guest',
      room: {
        code: parseRoomCode('ABCDEF')!,
        state: 'starting',
        hostReady: true,
        guestReady: true,
        matchId,
      },
    } as const;
    expect(parseRoomResponse(starting)).toEqual(starting);

    for (const invalid of [
      { ...waiting, extra: true },
      { ...waiting, viewerSeat: 'spectator' },
      { ...waiting, room: { ...waiting.room, extra: true } },
      { ...waiting, room: { ...waiting.room, state: 'unknown' } },
      { ...waiting, room: { ...waiting.room, matchId } },
      { ...starting, room: { ...starting.room, matchId: null } },
    ]) {
      expect(parseRoomResponse(invalid), JSON.stringify(invalid)).toBeNull();
    }
  });

  it('OLG-400 duel space actor一覧DTOをexact decodeする', () => {
    expect(DUEL_SPACE_ACTOR_KINDS).toEqual(['npc', 'player']);
    expect(DUEL_SPACE_ACTOR_STATUSES).toEqual(['open', 'away']);
    expect(DUEL_SPACE_INTERACTIONS).toEqual(['battle']);

    const npcId = parseDuelSpaceActorId('npc-slash');
    const playerId = parseDuelSpaceActorId('player-a1b2c3d4');
    if (!npcId || !playerId) throw new Error('Expected valid actorId fixtures');
    for (const invalid of ['', 'A', 'Has Spaces', '-leading', 'trailing-', 'x'.repeat(65), null, 42]) {
      expect(parseDuelSpaceActorId(invalid), JSON.stringify(invalid)).toBeNull();
    }

    const response = {
      type: 'duelSpace',
      updatedAtEpochMs: 1_723_000_000_000,
      actors: [
        {
          actorId: npcId,
          actorKind: 'npc',
          displayName: '剣聖の一閃',
          portraitKey: '1-A003-USR',
          status: 'open',
          interactions: ['battle'],
        },
        {
          actorId: playerId,
          actorKind: 'player',
          displayName: 'しろたぬきの42',
          portraitKey: 'player',
          status: 'open',
          interactions: [],
        },
      ],
    } as const;
    expect(parseDuelSpaceResponse(response)).toEqual(response);
    expect(parseDuelSpaceResponse({ ...response, actors: [] })).toEqual({ ...response, actors: [] });

    for (const invalid of [
      { ...response, extra: true },
      { ...response, type: 'duelspace' },
      { ...response, updatedAtEpochMs: -1 },
      { ...response, actors: [{ ...response.actors[0], extra: true }] },
      { ...response, actors: [{ ...response.actors[0], actorKind: 'npcs' }] },
      { ...response, actors: [{ ...response.actors[0], status: 'busy' }] },
      { ...response, actors: [{ ...response.actors[0], interactions: ['battle', 'battle'] }] },
      { ...response, actors: [{ ...response.actors[0], interactions: ['chat'] }] },
      { ...response, actors: Array.from({ length: 201 }, () => response.actors[0]) },
    ]) {
      expect(parseDuelSpaceResponse(invalid), JSON.stringify(invalid)).toBeNull();
    }
  });

  it('OLG-407 障害/混雑/メンテナンス/機能停止の状態表示DTOをexact decodeする', () => {
    expect(SERVICE_STATUS_LEVELS).toEqual(['normal', 'congested', 'incident', 'maintenance']);
    expect(SERVICE_STATUS_FEATURES).toEqual(['duelSpace', 'quickMatch', 'roomInvite']);

    const response = {
      type: 'serviceStatus',
      level: 'maintenance',
      message: '19:00-19:30 メンテナンス予定',
      disabledFeatures: ['duelSpace', 'quickMatch'],
      updatedAtEpochMs: 1_723_000_000_000,
    } as const;
    expect(parseServiceStatusResponse(response)).toEqual(response);

    const normal = {
      type: 'serviceStatus',
      level: 'normal',
      message: null,
      disabledFeatures: [],
      updatedAtEpochMs: 0,
    } as const;
    expect(parseServiceStatusResponse(normal)).toEqual(normal);

    for (const invalid of [
      { ...response, extra: true },
      { ...response, type: 'servicestatus' },
      { ...response, level: 'down' },
      { ...response, message: '' },
      { ...response, message: 'x'.repeat(MAX_SERVICE_STATUS_MESSAGE_LENGTH + 1) },
      { ...response, disabledFeatures: ['duelSpace', 'duelSpace'] },
      { ...response, disabledFeatures: ['chat'] },
      { ...response, updatedAtEpochMs: -1 },
      { ...response, updatedAtEpochMs: 1.5 },
      null,
      'serviceStatus',
      [],
    ]) {
      expect(parseServiceStatusResponse(invalid), JSON.stringify(invalid)).toBeNull();
    }

    const updateInput = {
      level: 'congested',
      message: null,
      disabledFeatures: ['roomInvite'],
    } as const;
    expect(parseServiceStatusUpdateInput(updateInput)).toEqual(updateInput);
    expect(parseServiceStatusUpdateInput({ ...response })).toBeNull();
    for (const invalid of [
      { ...updateInput, extra: true },
      { ...updateInput, level: 'down' },
      { ...updateInput, message: '' },
      { ...updateInput, disabledFeatures: ['roomInvite', 'roomInvite'] },
      null,
    ]) {
      expect(parseServiceStatusUpdateInput(invalid), JSON.stringify(invalid)).toBeNull();
    }
  });

  it('OLG-500 通報分類・年齢帯・保存期間の方針値を固定する', () => {
    expect(COMMUNITY_REPORT_CATEGORIES).toEqual([
      'abusiveLanguage',
      'discriminationOrSexual',
      'personalInformation',
      'threatOrSelfHarm',
      'rmtOrFraud',
      'spam',
      'other',
    ]);
    for (const category of COMMUNITY_REPORT_CATEGORIES) {
      expect(parseCommunityReportCategory(category)).toBe(category);
    }
    for (const invalid of ['harassment', '', null, undefined, 0, {}]) {
      expect(parseCommunityReportCategory(invalid), JSON.stringify(invalid)).toBeNull();
    }

    expect(CHAT_AGE_BANDS).toEqual(['unconfirmed', 'underAgeRestricted', 'confirmedAdultOrTeen']);
    expect(CHAT_POST_KINDS).toEqual(['freeformText', 'officialTemplate', 'sticker']);

    // 安全側初期値: 未確認/低年齢は自由記述を許可しない
    expect(resolveAllowedChatPostKinds('unconfirmed')).toEqual(['officialTemplate', 'sticker']);
    expect(resolveAllowedChatPostKinds('underAgeRestricted')).toEqual(['officialTemplate', 'sticker']);
    expect(resolveAllowedChatPostKinds('confirmedAdultOrTeen')).toEqual([
      'freeformText',
      'officialTemplate',
      'sticker',
    ]);

    expect(CHAT_MESSAGE_RETENTION_DAYS).toBe(90);
    expect(MODERATION_RECORD_RETENTION_DAYS).toBe(365);

    const day = 24 * 60 * 60 * 1_000;
    const createdAt = 10_000 * day;
    expect(isChatMessagePastRetention(createdAt, createdAt + 89 * day)).toBe(false);
    expect(isChatMessagePastRetention(createdAt, createdAt + 90 * day)).toBe(true);
    for (const invalid of [-1, 1.5, Number.NaN]) {
      expect(isChatMessagePastRetention(invalid, createdAt), String(invalid)).toBe(false);
      expect(isChatMessagePastRetention(createdAt, invalid), String(invalid)).toBe(false);
    }

    const resolvedAt = 10_000 * day;
    expect(isModerationRecordPastRetention(null, resolvedAt + 10_000 * day)).toBe(false);
    expect(isModerationRecordPastRetention(resolvedAt, resolvedAt + 364 * day)).toBe(false);
    expect(isModerationRecordPastRetention(resolvedAt, resolvedAt + 365 * day)).toBe(true);
    for (const invalid of [-1, 1.5, Number.NaN]) {
      expect(isModerationRecordPastRetention(invalid, resolvedAt), String(invalid)).toBe(false);
      expect(isModerationRecordPastRetention(resolvedAt, invalid), String(invalid)).toBe(false);
    }
  });

  it('OLG-502 isValidReportReceiptIdFormat: 通報の受付番号の形を検査する', () => {
    for (const bad of [
      'sup-20260807-000000',
      'SUP-20260807-000000', // 問い合わせ(SUP-)の受付番号と混同しない
      'rpt-20260807-000000',
      'RPT-2026087-000000',
      'RPT-20260807-00000',
      'RPT-20260807-0000000',
      '',
      null,
      undefined,
      42,
    ]) {
      expect(isValidReportReceiptIdFormat(bad), String(bad)).toBe(false);
    }
    expect(isValidReportReceiptIdFormat('RPT-20260807-000001')).toBe(true);
  });

  it('OLG-502 parseReportSubmissionInput: 通報の対象文・チャンネル・分類を送るリクエストを読み取る', () => {
    for (const category of COMMUNITY_REPORT_CATEGORIES) {
      const input = {
        channel: 'general',
        category,
        targetMessage: { messageId: 'msg_00112233', body: '対象の発言' },
        contextBefore: [],
        contextAfter: [],
        idempotencyKey: 'report-key-1',
      };
      expect(parseReportSubmissionInput(input), category).toEqual(input);
    }

    const input = {
      channel: 'general',
      category: 'spam',
      targetMessage: { messageId: 'msg_00112233', body: '対象の発言' },
      contextBefore: [],
      contextAfter: [],
      idempotencyKey: 'report-key-1',
    } as const;
    // bodyは空文字も許容する（削除済みメッセージ等の証跡を落とさないため）。
    expect(parseReportSubmissionInput({
      ...input,
      targetMessage: { ...input.targetMessage, body: '' },
    })).toEqual({
      ...input,
      targetMessage: { ...input.targetMessage, body: '' },
    });

    for (const invalid of [
      { ...input, extra: true },
      { ...input, channel: '' },
      { ...input, channel: 0 },
      { ...input, category: 'unknown' },
      { ...input, targetMessage: { ...input.targetMessage, extra: true } },
      { ...input, targetMessage: { ...input.targetMessage, messageId: '' } },
      { ...input, targetMessage: { ...input.targetMessage, messageId: 0 } },
      { ...input, targetMessage: { ...input.targetMessage, body: 0 } },
      { ...input, targetMessage: null },
      { channel: input.channel, category: input.category },
      {},
      null,
      undefined,
      'general',
    ]) {
      expect(parseReportSubmissionInput(invalid), JSON.stringify(invalid)).toBeNull();
    }
  });

  it('OLG-502 isValidReportSubmissionIdempotencyKey/parseReportSubmissionInput: 再送用の一意キーの形式を検査する', () => {
    for (const key of ['a', 'report-key_1', 'A'.repeat(128), '0123456789']) {
      expect(isValidReportSubmissionIdempotencyKey(key), key).toBe(true);
      expect(REPORT_SUBMISSION_IDEMPOTENCY_KEY_PATTERN.test(key), key).toBe(true);
    }
    for (const bad of ['', 'A'.repeat(129), 'has space', 'has/slash', 'あ', null, undefined, 42, {}]) {
      expect(isValidReportSubmissionIdempotencyKey(bad), String(bad)).toBe(false);
    }

    const base = {
      channel: 'general',
      category: 'spam',
      targetMessage: { messageId: 'msg_00112233', body: '対象の発言' },
      contextBefore: [],
      contextAfter: [],
    } as const;
    for (const invalid of [
      { ...base },
      { ...base, idempotencyKey: '' },
      { ...base, idempotencyKey: 'A'.repeat(129) },
      { ...base, idempotencyKey: 'has space' },
      { ...base, idempotencyKey: 42 },
      { ...base, idempotencyKey: null },
    ]) {
      expect(parseReportSubmissionInput(invalid), JSON.stringify(invalid)).toBeNull();
    }
    // 同一idempotencyKeyでの再送を通せるよう、境界の128文字ちょうども受理する
    const atMaxKey = 'a'.repeat(128);
    expect(parseReportSubmissionInput({ ...base, idempotencyKey: atMaxKey })).toEqual({
      ...base,
      idempotencyKey: atMaxKey,
    });
  });

  it('OLG-502 parseReportSubmissionResponse: 通報の受付レスポンスを読み取る', () => {
    for (const category of COMMUNITY_REPORT_CATEGORIES) {
      const response = {
        type: 'reportSubmission',
        receiptId: 'RPT-20260812-000001',
        category,
      } as const;
      expect(parseReportSubmissionResponse(response), category).toEqual(response);
    }

    const response = {
      type: 'reportSubmission',
      receiptId: 'RPT-20260812-000001',
      category: 'spam',
    } as const;
    for (const invalid of [
      { ...response, extra: true },
      { ...response, type: 'report' },
      { ...response, receiptId: 'SUP-20260812-000001' }, // 問い合わせ(SUP-)の受付番号と混同しない
      { ...response, receiptId: 'RPT-20260812-00001' },
      { ...response, category: 'unknown' },
      {},
      null,
      undefined,
      'RPT-20260812-000001',
    ]) {
      expect(parseReportSubmissionResponse(invalid), JSON.stringify(invalid)).toBeNull();
    }
  });

  it('OLG-502 parseReportSubmissionInput: 対象文・前後文脈を件数・文字数の上限つきで受理する', () => {
    const contextMessage = (id: string, bodyLength = 3) => ({
      messageId: id,
      body: 'あ'.repeat(bodyLength),
    });
    const validInput = {
      channel: 'general',
      category: 'spam' as const,
      targetMessage: { messageId: 'target-1', body: '対象の本文' },
      contextBefore: [contextMessage('before-1'), contextMessage('before-2')],
      contextAfter: [contextMessage('after-1')],
      idempotencyKey: 'report-key-1',
    };
    expect(parseReportSubmissionInput(validInput)).toEqual(validInput);

    // 前後文脈は空配列でもよい(直前/直後にログが無いケース)
    expect(
      parseReportSubmissionInput({ ...validInput, contextBefore: [], contextAfter: [] }),
    ).toEqual({ ...validInput, contextBefore: [], contextAfter: [] });

    // 件数の上限: 片側ちょうどMAX_REPORT_EVIDENCE_CONTEXT_MESSAGES件までは受理し、1件超えたら拒否する
    const atMax = Array.from({ length: MAX_REPORT_EVIDENCE_CONTEXT_MESSAGES }, (_, i) =>
      contextMessage(`before-${i}`),
    );
    const overMax = [...atMax, contextMessage('before-over')];
    expect(parseReportSubmissionInput({ ...validInput, contextBefore: atMax })).toEqual({
      ...validInput,
      contextBefore: atMax,
    });
    expect(parseReportSubmissionInput({ ...validInput, contextBefore: overMax })).toBeNull();
    expect(
      parseReportSubmissionInput({
        ...validInput,
        contextAfter: Array.from({ length: MAX_REPORT_EVIDENCE_CONTEXT_MESSAGES + 1 }, (_, i) =>
          contextMessage(`after-${i}`),
        ),
      }),
    ).toBeNull();

    // 文字数の上限: 1件あたりMAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH文字までは受理し、1文字超えたら拒否する
    const bodyAtMax = contextMessage('before-1', MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH);
    expect(
      parseReportSubmissionInput({ ...validInput, contextBefore: [bodyAtMax] }),
    ).toEqual({ ...validInput, contextBefore: [bodyAtMax] });
    expect(
      parseReportSubmissionInput({
        ...validInput,
        contextAfter: [contextMessage('after-1', MAX_REPORT_EVIDENCE_MESSAGE_BODY_LENGTH + 1)],
      }),
    ).toBeNull();

    for (const invalid of [
      { ...validInput, contextBefore: undefined },
      { ...validInput, contextAfter: undefined },
      { ...validInput, contextBefore: 'not-an-array' },
      { ...validInput, contextBefore: [{ messageId: '', body: 'x' }] },
      { ...validInput, contextBefore: [{ messageId: 'ok', body: 42 }] },
      { ...validInput, contextBefore: [{ messageId: 'ok' }] },
      { channel: 'general', category: 'spam', targetMessage: validInput.targetMessage }, // キー欠落
      {
        channel: validInput.channel,
        category: validInput.category,
        targetMessage: validInput.targetMessage,
        contextBefore: validInput.contextBefore,
        contextAfter: validInput.contextAfter,
      }, // idempotencyKey欠落
      null,
      undefined,
      'not-an-object',
    ]) {
      expect(parseReportSubmissionInput(invalid), JSON.stringify(invalid)).toBeNull();
    }
  });

  it('OLG-502 parseReportSubmissionInput: 正しい形を受理し、キー欠落・型違反・余分なキーを拒否する', () => {
    const valid = {
      channel: 'ja-duel-space-1',
      category: 'spam',
      targetMessage: { messageId: 'msg-1', body: '通報対象の本文' },
      contextBefore: [],
      contextAfter: [],
      idempotencyKey: 'report-key-1',
    };
    expect(parseReportSubmissionInput(valid)).toEqual(valid);

    for (const invalid of [
      null,
      undefined,
      42,
      'string',
      [],
      { ...valid, channel: '' },
      { ...valid, channel: 42 },
      { ...valid, category: 'harassment' },
      { ...valid, targetMessage: { messageId: '', body: '本文' } },
      { ...valid, targetMessage: { messageId: 'msg-1' } },
      { ...valid, targetMessage: { messageId: 'msg-1', body: 42 } },
      { ...valid, extra: 'not-allowed' },
      { channel: valid.channel, category: valid.category },
      { channel: valid.channel, category: valid.category, targetMessage: valid.targetMessage, contextBefore: valid.contextBefore, contextAfter: valid.contextAfter }, // idempotencyKey欠落
      { ...valid, idempotencyKey: '' },
      { ...valid, idempotencyKey: 'has space' },
      { ...valid, idempotencyKey: 42 },
    ]) {
      expect(parseReportSubmissionInput(invalid), JSON.stringify(invalid)).toBeNull();
    }
  });

  it('OLG-502 validateReportSubmission: 通常の対象メッセージを受理する', () => {
    const input = parseReportSubmissionInput({
      channel: 'ja-duel-space-1',
      category: 'abusiveLanguage',
      targetMessage: { messageId: 'msg-1', body: '通報対象の本文' },
      contextBefore: [],
      contextAfter: [],
      idempotencyKey: 'report-key-1',
    });
    if (!input) throw new Error('Expected parsed input');
    expect(validateReportSubmission(input)).toEqual({ ok: true });
  });

  it('OLG-502 validateReportSubmission: 空/空白のみの対象メッセージ本文はTARGET_MESSAGE_BODY_EMPTY', () => {
    for (const body of ['', '   ', '\n\t']) {
      const input = parseReportSubmissionInput({
        channel: 'ja-duel-space-1',
        category: 'spam',
        targetMessage: { messageId: 'msg-1', body },
        contextBefore: [],
        contextAfter: [],
        idempotencyKey: 'report-key-1',
      });
      if (!input) throw new Error('Expected parsed input');
      expect(validateReportSubmission(input), JSON.stringify(body)).toEqual({
        ok: false,
        reason: 'TARGET_MESSAGE_BODY_EMPTY',
      });
    }
  });

  it('OLG-502 validateReportSubmission: 対象メッセージ本文の上限ちょうどは受理、超過はTARGET_MESSAGE_BODY_TOO_LONGでtrimはしない', () => {
    const exact = 'あ'.repeat(REPORT_SUBMISSION_TARGET_MESSAGE_BODY_MAX_LENGTH);
    const exactInput = parseReportSubmissionInput({
      channel: 'ja-duel-space-1',
      category: 'spam',
      targetMessage: { messageId: 'msg-1', body: exact },
      contextBefore: [],
      contextAfter: [],
      idempotencyKey: 'report-key-1',
    });
    if (!exactInput) throw new Error('Expected parsed input');
    expect(validateReportSubmission(exactInput)).toEqual({ ok: true });

    const over = 'あ'.repeat(REPORT_SUBMISSION_TARGET_MESSAGE_BODY_MAX_LENGTH + 1);
    const overInput = parseReportSubmissionInput({
      channel: 'ja-duel-space-1',
      category: 'spam',
      targetMessage: { messageId: 'msg-1', body: over },
      contextBefore: [],
      contextAfter: [],
      idempotencyKey: 'report-key-1',
    });
    if (!overInput) throw new Error('Expected parsed input');
    expect(validateReportSubmission(overInput)).toEqual({
      ok: false,
      reason: 'TARGET_MESSAGE_BODY_TOO_LONG',
    });

    // 前後空白を含む本文でも証跡として原文をそのまま扱う(trimしない)
    const padded = `  ${exact}  `;
    const paddedInput = parseReportSubmissionInput({
      channel: 'ja-duel-space-1',
      category: 'spam',
      targetMessage: { messageId: 'msg-1', body: padded },
      contextBefore: [],
      contextAfter: [],
      idempotencyKey: 'report-key-1',
    });
    if (!paddedInput) throw new Error('Expected parsed input');
    expect(validateReportSubmission(paddedInput)).toEqual({
      ok: false,
      reason: 'TARGET_MESSAGE_BODY_TOO_LONG',
    });
  });
  it('OLG-406 validateSupportTicketSubmission: 全種別・全kindを受理しtrim後のbodyを返す', () => {
    for (const category of SUPPORT_TICKET_CATEGORIES) {
      for (const kind of SUPPORT_TICKET_KINDS) {
        const result = validateSupportTicketSubmission({
          category,
          kind,
          body: '  対戦中にカードが引けません  ',
        });
        expect(result, `${category}/${kind}`).toEqual({ ok: true, body: '対戦中にカードが引けません' });
      }
    }
  });

  it('OLG-406 validateSupportTicketSubmission: 未知/欠落したcategory・kindを拒否する', () => {
    const valid = { category: 'bug', kind: 'response_required', body: '本文' } as const;
    expect(validateSupportTicketSubmission({ ...valid, category: 'unknown' })).toEqual({
      ok: false,
      reason: 'CATEGORY_INVALID',
    });
    expect(validateSupportTicketSubmission({})).toEqual({ ok: false, reason: 'CATEGORY_INVALID' });
    expect(validateSupportTicketSubmission(null as never)).toEqual({
      ok: false,
      reason: 'CATEGORY_INVALID',
    });
    expect(validateSupportTicketSubmission({ ...valid, kind: 'urgent' })).toEqual({
      ok: false,
      reason: 'KIND_INVALID',
    });
  });

  it('OLG-406 validateSupportTicketSubmission: 空/空白のみ・未指定・非文字列はBODY_EMPTY', () => {
    const base = { category: 'bug', kind: 'response_required' } as const;
    expect(validateSupportTicketSubmission({ ...base, body: '' })).toEqual({
      ok: false,
      reason: 'BODY_EMPTY',
    });
    expect(validateSupportTicketSubmission({ ...base, body: '   ' })).toEqual({
      ok: false,
      reason: 'BODY_EMPTY',
    });
    expect(validateSupportTicketSubmission(base)).toEqual({ ok: false, reason: 'BODY_EMPTY' });
    expect(validateSupportTicketSubmission({ ...base, body: 123 })).toEqual({
      ok: false,
      reason: 'BODY_EMPTY',
    });
  });

  it('OLG-406 validateSupportTicketSubmission: 上限ちょうどは受理、超過はBODY_TOO_LONG', () => {
    const base = { category: 'bug', kind: 'response_required' } as const;
    const exact = 'あ'.repeat(SUPPORT_TICKET_BODY_MAX_LENGTH);
    expect(validateSupportTicketSubmission({ ...base, body: exact }).ok).toBe(true);
    const over = 'あ'.repeat(SUPPORT_TICKET_BODY_MAX_LENGTH + 1);
    expect(validateSupportTicketSubmission({ ...base, body: over })).toEqual({
      ok: false,
      reason: 'BODY_TOO_LONG',
    });
  });

  it('OLG-406 buildSupportTicketDiagnosticSnapshot: 同意の有無で任意項目の採否が変わる', () => {
    const context = {
      buildId: 'b1',
      os: 'iOS',
      browser: 'Safari',
      screenSize: '390x844',
      locale: 'ja-JP',
      networkStatus: '4g',
    };
    expect(buildSupportTicketDiagnosticSnapshot(context, false)).toEqual({});
    const snapshot = buildSupportTicketDiagnosticSnapshot(context, true);
    for (const field of SUPPORT_TICKET_OPTIONAL_DIAGNOSTIC_FIELDS) {
      expect(snapshot[field]).toBe(context[field]);
    }
  });

  it('OLG-406 buildSupportTicketDiagnosticSnapshot: 対戦中情報は同意に関わらず両方揃った時だけ含む', () => {
    expect(buildSupportTicketDiagnosticSnapshot({ matchId: 'match-1', eventSequence: 42 }, false)).toEqual({
      matchId: 'match-1',
      eventSequence: 42,
    });
    expect(buildSupportTicketDiagnosticSnapshot({ matchId: 'match-1', eventSequence: 42 }, true)).toEqual({
      matchId: 'match-1',
      eventSequence: 42,
    });
    expect(buildSupportTicketDiagnosticSnapshot({ matchId: 'match-1' }, false)).toEqual({});
    expect(buildSupportTicketDiagnosticSnapshot({ eventSequence: 1 }, false)).toEqual({});
    expect(buildSupportTicketDiagnosticSnapshot(undefined, true)).toEqual({});
    expect(buildSupportTicketDiagnosticSnapshot(null, false)).toEqual({});
  });

  it('OLG-406 isValidSupportReceiptIdFormat/parseSupportTicketResponse: 受付番号の形を検査する', () => {
    for (const bad of [
      'sup-20260807-000000',
      'SUP-2026087-000000',
      'SUP-20260807-00000',
      'SUP-20260807-0000000',
      '',
      null,
      undefined,
      42,
    ]) {
      expect(isValidSupportReceiptIdFormat(bad), String(bad)).toBe(false);
    }
    expect(isValidSupportReceiptIdFormat('SUP-20260807-000001')).toBe(true);

    const response = {
      type: 'supportTicket',
      receiptId: 'SUP-20260807-000001',
      kind: 'response_required',
    } as const;
    expect(parseSupportTicketResponse(response)).toEqual(response);
    for (const invalid of [
      { ...response, extra: true },
      { ...response, type: 'support' },
      { ...response, receiptId: 'SUP-20260807-00001' },
      { ...response, kind: 'urgent' },
    ]) {
      expect(parseSupportTicketResponse(invalid), JSON.stringify(invalid)).toBeNull();
    }
  });

  const ADMIN_TICKET = {
    ticketId: 'ticket-1',
    receiptId: 'SUP-20260811-000001',
    category: 'bug',
    kind: 'response_required',
    status: 'open',
    body: 'ログインできません',
    submittedAtEpochMs: 1_723_000_000_000,
  } as const;

  it('OLG-406残り parseSupportTicketAdminListResponse: 一覧DTOを検査する', () => {
    const response = { type: 'supportTicketAdminList', tickets: [ADMIN_TICKET] } as const;
    expect(parseSupportTicketAdminListResponse(response)).toEqual(response);
    expect(parseSupportTicketAdminListResponse({ type: 'supportTicketAdminList', tickets: [] })).toEqual({
      type: 'supportTicketAdminList',
      tickets: [],
    });
    for (const invalid of [
      { ...response, extra: true },
      { ...response, type: 'supportTicket' },
      { ...response, tickets: 'not-an-array' },
      { type: 'supportTicketAdminList', tickets: [{ ...ADMIN_TICKET, status: 'archived' }] },
      { type: 'supportTicketAdminList', tickets: [{ ...ADMIN_TICKET, category: 'unknown' }] },
      { type: 'supportTicketAdminList', tickets: [{ ...ADMIN_TICKET, submittedAtEpochMs: -1 }] },
      { type: 'supportTicketAdminList', tickets: [{ ...ADMIN_TICKET, extra: true }] },
    ]) {
      expect(parseSupportTicketAdminListResponse(invalid), JSON.stringify(invalid)).toBeNull();
    }
  });

  it('OLG-406残り parseSupportTicketAdminListInput: filter省略時はdefault limitを補い、上限を丸める', () => {
    expect(parseSupportTicketAdminListInput({ status: null, before: null, limit: null })).toEqual({
      status: null,
      beforeEpochMs: null,
      limit: SUPPORT_TICKET_ADMIN_LIST_LIMIT_DEFAULT,
    });
    expect(
      parseSupportTicketAdminListInput({
        status: 'open',
        before: '2026-08-11T12:00:00Z',
        limit: SUPPORT_TICKET_ADMIN_LIST_LIMIT_MAX + 50,
      }),
    ).toEqual({
      status: 'open',
      beforeEpochMs: Date.parse('2026-08-11T12:00:00Z'),
      limit: SUPPORT_TICKET_ADMIN_LIST_LIMIT_MAX,
    });
    for (const invalid of [
      { status: 'archived', before: null, limit: null },
      { status: null, before: 'not-a-date', limit: null },
      { status: null, before: null, limit: 0 },
      { status: null, before: null, limit: 1.5 },
      { status: null, before: null }, // limitキー欠落
      { status: null, before: null, limit: null, extra: true },
    ]) {
      expect(parseSupportTicketAdminListInput(invalid), JSON.stringify(invalid)).toBeNull();
    }
  });

  it('OLG-406残り parseSupportTicketAdminStatusUpdateInput: ticketId/status/noteの形を検査する', () => {
    const ticketId = '55555555-6666-4777-8888-999999999999';
    for (const status of SUPPORT_TICKET_STATUSES) {
      expect(parseSupportTicketAdminStatusUpdateInput({ ticketId, status, note: null })).toEqual({
        ticketId,
        status,
        note: null,
      });
    }
    expect(parseSupportTicketAdminStatusUpdateInput({ ticketId, status: 'open', note: '対応中' })).toEqual({
      ticketId,
      status: 'open',
      note: '対応中',
    });
    for (const invalid of [
      { ticketId: 'not-a-uuid', status: 'open', note: null },
      { ticketId, status: 'archived', note: null },
      { ticketId, status: 'open', note: 'x'.repeat(501) },
      { ticketId, status: 'open', note: 42 },
      { ticketId, status: 'open' }, // noteキー欠落
      { ticketId, status: 'open', note: null, extra: true },
    ]) {
      expect(parseSupportTicketAdminStatusUpdateInput(invalid), JSON.stringify(invalid)).toBeNull();
    }
  });

  const SUPPORT_MESSAGE = {
    messageId: '1',
    sender: 'admin',
    body: 'ご連絡ありがとうございます。確認しています。',
    createdAtEpochMs: 1_723_000_000_000,
  } as const;

  it('OLG-406残り parseSupportMessageListResponse: 返信スレッドDTOを検査する', () => {
    const response = { type: 'supportMessageList', messages: [SUPPORT_MESSAGE] } as const;
    expect(parseSupportMessageListResponse(response)).toEqual(response);
    expect(parseSupportMessageListResponse({ type: 'supportMessageList', messages: [] })).toEqual({
      type: 'supportMessageList',
      messages: [],
    });
    for (const sender of SUPPORT_MESSAGE_SENDERS) {
      expect(
        parseSupportMessageListResponse({
          type: 'supportMessageList',
          messages: [{ ...SUPPORT_MESSAGE, sender }],
        }),
      ).toEqual({ type: 'supportMessageList', messages: [{ ...SUPPORT_MESSAGE, sender }] });
    }
    for (const invalid of [
      { ...response, extra: true },
      { ...response, type: 'supportMessage' },
      { ...response, messages: 'not-an-array' },
      { type: 'supportMessageList', messages: [{ ...SUPPORT_MESSAGE, sender: 'system' }] },
      { type: 'supportMessageList', messages: [{ ...SUPPORT_MESSAGE, body: '' }] },
      { type: 'supportMessageList', messages: [{ ...SUPPORT_MESSAGE, body: 'x'.repeat(2_001) }] },
      { type: 'supportMessageList', messages: [{ ...SUPPORT_MESSAGE, createdAtEpochMs: -1 }] },
      { type: 'supportMessageList', messages: [{ ...SUPPORT_MESSAGE, extra: true }] },
    ]) {
      expect(parseSupportMessageListResponse(invalid), JSON.stringify(invalid)).toBeNull();
    }
  });

  it('OLG-406残り parseSupportMessageListInput: ticketIdの形を検査する', () => {
    const ticketId = '55555555-6666-4777-8888-999999999999';
    expect(parseSupportMessageListInput({ ticketId })).toEqual({ ticketId });
    for (const invalid of [
      { ticketId: 'not-a-uuid' },
      { ticketId, extra: true },
      { ticketId: 42 },
      {},
    ]) {
      expect(parseSupportMessageListInput(invalid), JSON.stringify(invalid)).toBeNull();
    }
  });

  it('OLG-406残り parseSupportMessageReplyInput: ticketId/bodyの形と長さを検査する', () => {
    const ticketId = '55555555-6666-4777-8888-999999999999';
    expect(parseSupportMessageReplyInput({ ticketId, body: 'ご返信します' })).toEqual({
      ticketId,
      body: 'ご返信します',
    });
    expect(parseSupportMessageReplyInput({ ticketId, body: 'x'.repeat(2_000) })).toEqual({
      ticketId,
      body: 'x'.repeat(2_000),
    });
    for (const invalid of [
      { ticketId: 'not-a-uuid', body: 'ご返信します' },
      { ticketId, body: '' },
      { ticketId, body: 'x'.repeat(2_001) },
      { ticketId, body: 42 },
      { ticketId, body: 'ご返信します', extra: true },
      { ticketId }, // bodyキー欠落
    ]) {
      expect(parseSupportMessageReplyInput(invalid), JSON.stringify(invalid)).toBeNull();
    }
  });

  it('OLG-406残り parseSupportTicketThreadRequest: 受付番号の形を検査する', () => {
    const receiptId = 'SUP-20260811-000001';
    expect(parseSupportTicketThreadRequest({ receiptId })).toEqual({ receiptId });
    for (const invalid of [
      { receiptId: 'SUP-2026081-000001' },
      { receiptId: 'sup-20260811-000001' },
      { receiptId, extra: true },
      { receiptId: 42 },
      {},
    ]) {
      expect(parseSupportTicketThreadRequest(invalid), JSON.stringify(invalid)).toBeNull();
    }
  });

  it('OLG-406残り parseSupportTicketPlayerReplyInput: 受付番号/bodyの形と長さを検査する', () => {
    const receiptId = 'SUP-20260811-000001';
    expect(parseSupportTicketPlayerReplyInput({ receiptId, body: '状況を教えてください' })).toEqual({
      receiptId,
      body: '状況を教えてください',
    });
    expect(parseSupportTicketPlayerReplyInput({ receiptId, body: 'x'.repeat(2_000) })).toEqual({
      receiptId,
      body: 'x'.repeat(2_000),
    });
    for (const invalid of [
      { receiptId: 'not-a-receipt', body: '状況を教えてください' },
      { receiptId, body: '' },
      { receiptId, body: 'x'.repeat(2_001) },
      { receiptId, body: 42 },
      { receiptId, body: '状況を教えてください', extra: true },
      { receiptId }, // bodyキー欠落
    ]) {
      expect(parseSupportTicketPlayerReplyInput(invalid), JSON.stringify(invalid)).toBeNull();
    }
  });
});
