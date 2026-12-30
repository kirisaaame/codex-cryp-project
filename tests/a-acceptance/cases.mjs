// Each row is a projection of one documented case, not a replacement for its raw evidence.
// Literal values are exact expectations. Arrays record ordered observations.
const connected = { transport: 'webtransport_quic', sockets: 0, udpObserved: true, sameInstance: true };
const isolated = { rooms: 0, bindings: 0, cacheEntries: 0, aiTasks: 0 };
const certificate = {
  ready: true, trustUnchanged: true, browserRejected: true, handshakeFailure: true,
  matchingDiagnostic: true, hello: 0, joins: 0, created: 0, sessionAssigned: false,
};
const malformed = {
  reply: 'ProtocolError', code: 'UNKNOWN_FIELD', node: 'decode', source: 'server_runtime',
  decisions: 0, commits: 0, peerPushes: 0, synced: true, unchangedViews: true, revisionDelta: 0,
};

export const rules = {
  'S6-01': { ...connected, loadedOffline: true, failedBeforeStart: true, guessedCause: false, healthRequests: 0 },
  'S6-02': { readyBeforeHello: true, earlyJoins: 0, matchingAck: true, staleUpdates: 0 },
  'S6-03': { ...connected, seats: 2, connections: 2, sameName: true, distinctPlayers: true,
    thirdJoin: 'ROOM_FULL', earlyStarts: 0, guestStarts: 0, battles: 1 },
  'S6-04': { cancelledSends: 0, commits: 1, peerUpdates: 1, publicViewsMatch: true,
    leakedCards: 0, rejectedDelta: 0, recovered: true },
  'S6-05': { playsAfterEnd: 0, enemyTurns: 1, roundsAdvanced: 1, publicViewsMatch: true },
  'S6-06': { ...connected, windows: 2, bothWon: true, bothLost: true, extraTurns: 0,
    restart: 'Waiting', generationDelta: 1, readyCleared: true, newBattle: true },
  'S6-07': { ...connected, scenario: 'normal', sameName: true, botById: true,
    impersonations: 0, botActed: true, victory: true, restarted: true, remainingTasks: 0 },
  'S6-08': { waitingMs: 3000, unconfirmedMs: 7000, autoResends: 0, sameRequest: true,
    attempts: 2, deliveries: 1, commits: 1, crossConnectionResends: 0 },
  'S6-09': { staleRollbacks: 0, repeatedCharges: 0, repeatedAnimations: 0, oldBattleUpdates: 0 },
  'S6-10': { refreshAborted: true, closeAborted: true, replacementSeats: 0, playsAfterAbort: 0,
    otherRoomIntact: true, cleanedByDeadline: true },
  'S6-11': { closesPerPeer: [1, 1], reason: 'server_shutdown', finAfterNotice: true,
    disconnectsPerPeer: [1, 1], samePort: true, newInstance: true, resumed: false,
    cancelKeptGame: true, exitMs: withinExitBudget },
  'S6-12': { crashDetected: true, resumed: false, detectionMs: duration, cleanupMs: duration, cleaned: true },
  'S6-13': { connectionSummaries: [1, 1], newTrace: true, linkedAttempts: 2, sends: 2, animations: 2,
    replacedSnapshots: true, sourcesVerified: true, inventedValues: 0 },
  'S6-14': { peerUpdatedWhilePaused: true, speedIndependent: true, replaySends: 0,
    replayCommits: 0, resendWrites: 1, resendCommits: 0 },
  'S6-15': { defaultSize: true, narrow: true, zoom125: true, zoom150: true, targetUsable: true,
    cancelRestored: true, persisted: true, resetNeedsSave: true, corruptHandled: true, readOnlyHandled: true },
  'S6-16': { chineseOffline: true, keyboardPlay: true, focusVisible: true, drawerExit: true },

  'S7-01': { ...connected, trusted: true, hello: true, joined: true, status: 'applied',
    commits: 1, peerPushes: 1, syncMatches: true },
  'S7-02': { ...certificate, scenario: 'cert_untrusted', diagnosis: 'cert_untrusted', nameMatches: true },
  'S7-03': { ...certificate, scenario: 'cert_hostname', diagnosis: 'cert_hostname', trustedRoot: true },
  'S7-04': { unavailableClassifiedAsCert: false, trustedRecovery: true },
  'S7-05': { earlyDataEnabled: false, probeConfirmed: true, earlyPlays: 0, preHelloActions: 0 },
  'S7-06': { expired: 'validation', future: 'validation', corrupt: 'startup', keyMismatch: 'startup' },
  'S7-07': { scenario: 'duplicate_request', sameSession: true, identical: true,
    energy: [3, 2, 2], enemyHp: [60, 54, 54], handCount: [5, 4, 4], revision: [5, 6, 6],
    commits: [0, 1, 1], peerPushes: 1, duplicates: 21, code: 'DUPLICATE_COMMAND',
    originalStatus: 'applied', committedRevision: 6, matchingOriginals: 21, runtimeDedup: 21 },
  'S7-08': { reordered: 'duplicate', nextRound: 'duplicate', originalRevision: 6,
    currentSnapshot: true, rollback: false, cachedRejection: true },
  'S7-09': { altered: 'COMMAND_ID_CONFLICT', newCommits: 0, unchanged: true, originalRetained: true },
  'S7-10': { replayWrites: 0, replayCommits: 0, resendWrites: 1, sameCommand: true,
    newAttempt: true, resendCommits: 0 },
  'S7-11': { ...malformed, field: 'damage', value: 9999 },
  'S7-12': { ...malformed, field: 'energy', value: 9999 },
  'S7-13': { ...malformed, field: 'hp', value: 9999 },
  'S7-14': { newId: true, status: 'applied', energyCost: 1, damage: 6, revisionDelta: 1 },
  'S7-15': { oldRound: 'ROUND_MISMATCH', afterEnd: 'ALREADY_ENDED', otherCard: 'CARD_NOT_OWNED',
    ruleRejections: 3, commits: 0 },
  'S7-16': { code: 'EXPERIMENT_MISMATCH', mismatches: 3, extraBindings: 0, privateViews: 0,
    clientFixture: false, correctRunJoined: true },
  'S7-17': { confirmedBeforeStart: true, switchWarning: true, labelVisible: true, normalUnaffected: true,
    restoredTrust: true, cancelClean: true, failedStartClean: true, interruptClean: true,
    repeatedStopSafe: true, exitMs: withinExitBudget, processes: 0, ports: 0, ...isolated },
  'S7-18': { runtimeSources: 4, teachingLabelled: true, missingRejected: true,
    keyLogDisabled: true, allowlistChecked: true, sensitiveFields: 0 },
};
function duration(v) { return Number.isSafeInteger(v) && v >= 0; }
function withinExitBudget(v) { return duration(v) && v <= 3000; }
export const secondary = new Set(['S6-12', 'S6-16', 'S7-06']);
