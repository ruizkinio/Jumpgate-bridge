"use strict";

const crypto = require("node:crypto");

const { ProfileLifecycleCoordinator } = require("../lifecycle-invalidation");
const {
  assertBoundedString,
  assertIdentifier,
  assertNonNegativeInteger,
  assertPlainObject,
  assertPositiveInteger,
  cloneJson,
  codedError,
  readClock,
  stableScope,
} = require("../repository-utils");
const { withImmediateTransaction, withReadTransaction } = require("./connection");
const {
  assertContentKey,
  assertOptionalObject,
  isActiveProfile,
  normalizeRepositoryOptions,
  parseJson,
  prepareProfileStatus,
  requireActiveProfile,
  requireDatabase,
  stringifyJson,
} = require("./helpers");

const INCOMPLETE_OUTCOME_CLASSES = Object.freeze([
  "technical_playback_failure",
  "source_replacement",
  "accidental_selection",
  "intentional_abandonment",
  "interrupted_viewing",
  "unknown_outcome",
]);

const DEFAULT_MAX_EVENTS_PER_PROFILE = 10_000;
const DEFAULT_MAX_FEEDBACK_PER_PROFILE = 5_000;
const DEFAULT_MAX_IMPRESSIONS_PER_PROFILE = 20_000;
const DEFAULT_MAX_SELECTIONS_PER_PROFILE = 512;
const DEFAULT_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
const DEFAULT_SELECTION_TTL_MS = 10 * 60 * 1000;

const ACCIDENTAL_SELECTION_MAX_WATCHED_MS = 45_000;
const ACCIDENTAL_SELECTION_MAX_RATIO = 0.05;
const INTENTIONAL_ABANDONMENT_MAX_RATIO = 0.85;
const SOURCE_REPLACEMENT_WINDOW_MS = 180_000;
const INTERRUPTED_STOP_REASONS = new Set([
  "app_background",
  "system_sleep",
  "power_off",
  "idle_timeout",
]);
const USER_EXIT_STOP_REASONS = new Set(["user_stop", "user_back"]);
const EVENT_ID_PATTERN = /^[A-Za-z0-9_.:-]{8,160}$/;
const CANONICAL_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function conflictError(code, message) {
  const error = codedError(code, message);
  error.status = 409;
  return error;
}

function notFoundError(code, message) {
  const error = codedError(code, message);
  error.status = 404;
  return error;
}

function goneError(code, message) {
  const error = codedError(code, message);
  error.status = 410;
  return error;
}

function assertEventId(value, name = "eventId") {
  return assertBoundedString(value, name, 160, { pattern: EVENT_ID_PATTERN });
}

function assertDigest(value, name = "requestDigest") {
  return assertBoundedString(value, name, 64, { pattern: SHA256_PATTERN });
}

function assertOptionalUuid(value, name) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !CANONICAL_UUID_PATTERN.test(value)) {
    throw new TypeError(name + " must be a canonical lowercase UUID");
  }
  return value;
}

function selectionPurpose(profileId, deviceId, queryId, candidateId) {
  return (
    "native-source-selection:" +
    stableScope("native-source-selection", profileId, deviceId, queryId, candidateId)
  );
}

function completionDigest(payload) {
  return crypto
    .createHash("sha256")
    .update("jumpgate-behavioral-completion:v1\0", "utf8")
    .update(JSON.stringify(payload), "utf8")
    .digest("hex");
}

function hasBehavioralTables(db) {
  const row = db
    .prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'rec_behavioral_events'"
    )
    .get();
  return Boolean(row && row.present === 1);
}

/**
 * Pure 6-class incomplete outcome classifier.
 * Time alone NEVER decides between accidental selection, abandonment,
 * interruption, or technical failure: explicit user/system/error/switch
 * evidence is required; ambiguous or time-only observations stay unknown_outcome.
 */
function classifyIncompleteOutcome(evidence = {}) {
  const input = evidence && typeof evidence === "object" ? evidence : {};
  const eventKind = typeof input.eventKind === "string" ? input.eventKind : "";
  const errorCategory = typeof input.errorCategory === "string" ? input.errorCategory : "none";
  const errorCode = typeof input.errorCode === "string" ? input.errorCode.trim() : "";
  const stopReason = typeof input.stopReason === "string" ? input.stopReason : "unknown";
  const userInitiatedStop = input.userInitiatedStop === true;
  const switchedSource = input.switchedSource === true;
  const replacedWithinMs =
    Number.isSafeInteger(input.replacedWithinMs) && input.replacedWithinMs >= 0
      ? input.replacedWithinMs
      : null;
  const watchedMs =
    Number.isSafeInteger(input.watchedMs) && input.watchedMs >= 0 ? input.watchedMs : 0;
  const durationMs =
    Number.isSafeInteger(input.durationMs) && input.durationMs >= 0 ? input.durationMs : 0;
  const positionMs =
    Number.isSafeInteger(input.positionMs) && input.positionMs >= 0 ? input.positionMs : watchedMs;
  const rebufferCount =
    Number.isSafeInteger(input.rebufferCount) && input.rebufferCount >= 0 ? input.rebufferCount : 0;

  if (
    eventKind === "playback_error" ||
    stopReason === "playback_error" ||
    (errorCategory !== "" && errorCategory !== "none") ||
    errorCode.length > 0 ||
    (rebufferCount >= 3 && watchedMs < 120_000 && !USER_EXIT_STOP_REASONS.has(stopReason))
  ) {
    return "technical_playback_failure";
  }

  if (
    eventKind === "source_switch" ||
    stopReason === "source_switch" ||
    switchedSource ||
    (replacedWithinMs !== null && replacedWithinMs <= SOURCE_REPLACEMENT_WINDOW_MS)
  ) {
    return "source_replacement";
  }

  if (INTERRUPTED_STOP_REASONS.has(stopReason)) {
    return "interrupted_viewing";
  }

  const hasExplicitUserExit = userInitiatedStop || USER_EXIT_STOP_REASONS.has(stopReason);
  if (hasExplicitUserExit) {
    const watchedRatio = durationMs > 0 ? watchedMs / durationMs : 0;
    const positionRatio = durationMs > 0 ? positionMs / durationMs : 0;
    if (
      watchedMs <= ACCIDENTAL_SELECTION_MAX_WATCHED_MS &&
      (durationMs === 0 || watchedRatio < ACCIDENTAL_SELECTION_MAX_RATIO)
    ) {
      return "accidental_selection";
    }
    if (durationMs === 0 || positionRatio < INTENTIONAL_ABANDONMENT_MAX_RATIO) {
      return "intentional_abandonment";
    }
  }

  return "unknown_outcome";
}

function purgeBehavioralTablesInTransaction(db, profileId) {
  const id = assertIdentifier(profileId, "profile id");
  if (!hasBehavioralTables(db)) return 0;
  let removed = 0;
  removed += db.prepare("DELETE FROM rec_behavioral_events WHERE profile_id = ?").run(id).changes;
  removed += db.prepare("DELETE FROM rec_feedback_events WHERE profile_id = ?").run(id).changes;
  removed += db.prepare("DELETE FROM rec_impressions WHERE profile_id = ?").run(id).changes;
  removed += db.prepare("DELETE FROM native_source_selections WHERE profile_id = ?").run(id).changes;
  return removed;
}

function recordCompletionInSqliteTransaction(db, input, clock = Date.now, options = {}) {
  if (!hasBehavioralTables(db)) return null;
  const profileId = assertIdentifier(input.profileId, "profile id");
  const grantId = assertIdentifier(input.grantId, "history grant id");
  const eventId = assertEventId("completion:" + grantId, "completion eventId");
  const deviceId = input.deviceId ? assertIdentifier(input.deviceId, "device id") : null;
  const attemptId = assertOptionalUuid(input.attemptId, "attemptId");
  const sessionId = input.sessionId ? assertIdentifier(input.sessionId, "session id") : null;
  const sessionRevision = input.sessionRevision === undefined || input.sessionRevision === null
    ? null
    : assertPositiveInteger(input.sessionRevision, "sessionRevision", Number.MAX_SAFE_INTEGER);
  const historyGeneration = assertPositiveInteger(
    input.historyGeneration,
    "historyGeneration",
    Number.MAX_SAFE_INTEGER
  );
  const contentKey = input.contentKey ? assertContentKey(input.contentKey) : null;
  const canonicalIdentity = input.canonicalIdentity === undefined || input.canonicalIdentity === null
    ? null
    : assertOptionalObject(input.canonicalIdentity, "canonicalIdentity");
  const providerId = input.providerId ? assertBoundedString(input.providerId, "providerId", 256) : null;
  const watchedMs = assertNonNegativeInteger(input.watchedMs ?? 0, "watchedMs");
  const durationMs = assertNonNegativeInteger(input.durationMs ?? 0, "durationMs");
  const now = Number.isSafeInteger(input.createdAt) ? input.createdAt : readClock(clock);
  const maxEvents = options.maxEventsPerProfile ?? DEFAULT_MAX_EVENTS_PER_PROFILE;

  const payload = {
    derivedFrom: "accepted_history_completion",
    grantId,
    positionMs: assertNonNegativeInteger(input.positionMs ?? durationMs, "positionMs"),
    watchedMs,
    durationMs,
  };
  const digest = completionDigest({
    profileId,
    eventId,
    deviceId,
    attemptId,
    sessionId,
    historyGeneration,
    contentKey,
    watchedMs,
    durationMs,
  });

  const existing = db
    .prepare("SELECT * FROM rec_behavioral_events WHERE profile_id = ? AND event_id = ?")
    .get(profileId, eventId);
  if (existing) {
    if (existing.request_digest !== digest) {
      throw conflictError(
        "behavioral_event_conflict",
        "completion behavioral event conflicts with an existing record"
      );
    }
    return { status: "duplicate", event: mapBehavioralEventRow(existing) };
  }

  db.prepare(`
    INSERT INTO rec_behavioral_events (
      profile_id, event_id, event_kind, source_origin, device_id, attempt_id,
      session_id, session_revision, history_generation, content_key, canonical_identity,
      provider_id, completed, outcome_class, watched_ms, duration_ms,
      request_digest, payload_json, created_at
    ) VALUES (?, ?, 'completion', 'history_completion', ?, ?, ?, ?, ?, ?, ?, ?, 1, 'completed', ?, ?, ?, ?, ?)
  `).run(
    profileId,
    eventId,
    deviceId,
    attemptId,
    sessionId,
    sessionRevision,
    historyGeneration,
    contentKey,
    canonicalIdentity === null
      ? null
      : stringifyJson(canonicalIdentity, "canonicalIdentity", 16 * 1024),
    providerId,
    watchedMs,
    durationMs,
    digest,
    stringifyJson(payload, "completion behavioral payload", 32 * 1024),
    now
  );

  trimProfileTable(db, "rec_behavioral_events", profileId, maxEvents);
  const inserted = db
    .prepare("SELECT * FROM rec_behavioral_events WHERE profile_id = ? AND event_id = ?")
    .get(profileId, eventId);
  return { status: "recorded", event: mapBehavioralEventRow(inserted) };
}

function trimProfileTable(db, tableName, profileId, maxRows) {
  const allowedTables = new Set([
    "rec_behavioral_events",
    "rec_feedback_events",
    "rec_impressions",
  ]);
  if (!allowedTables.has(tableName)) throw new TypeError("unsupported behavioral table");
  db.prepare(`
    DELETE FROM ${tableName}
     WHERE profile_id = ?
       AND id NOT IN (
         SELECT id FROM ${tableName}
          WHERE profile_id = ?
          ORDER BY created_at DESC, id DESC
          LIMIT ?
       )
  `).run(profileId, profileId, maxRows);
}

function mapBehavioralEventRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    profileId: row.profile_id,
    eventId: row.event_id,
    eventKind: row.event_kind,
    sourceOrigin: row.source_origin,
    deviceId: row.device_id,
    attemptId: row.attempt_id,
    sessionId: row.session_id,
    sessionRevision: row.session_revision,
    historyGeneration: row.history_generation,
    contentKey: row.content_key,
    canonicalIdentity:
      row.canonical_identity === null
        ? null
        : parseJson(row.canonical_identity, "behavioral canonical identity"),
    providerId: row.provider_id,
    completed: row.completed === 1,
    outcomeClass: row.outcome_class,
    watchedMs: row.watched_ms,
    durationMs: row.duration_ms,
    requestDigest: row.request_digest,
    payload: parseJson(row.payload_json, "behavioral event payload"),
    createdAt: row.created_at,
  };
}

function mapFeedbackRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    profileId: row.profile_id,
    eventId: row.event_id,
    deviceId: row.device_id,
    historyGeneration: row.history_generation,
    itemId: row.item_id,
    canonicalIdentity:
      row.canonical_identity === null
        ? null
        : parseJson(row.canonical_identity, "feedback canonical identity"),
    feedback: row.feedback,
    snapshotId: row.snapshot_id,
    rowId: row.row_id,
    position: row.position,
    requestDigest: row.request_digest,
    createdAt: row.created_at,
  };
}

function mapImpressionRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    profileId: row.profile_id,
    eventId: row.event_id,
    deviceId: row.device_id,
    historyGeneration: row.history_generation,
    snapshotId: row.snapshot_id,
    rowId: row.row_id,
    position: row.position,
    itemId: row.item_id,
    interaction: row.interaction,
    viewedMs: row.viewed_ms,
    requestDigest: row.request_digest,
    createdAt: row.created_at,
  };
}

class SqliteBehavioralEventsRepository {
  constructor(databaseOrOptions, extraOptions) {
    const options = normalizeRepositoryOptions(databaseOrOptions, extraOptions);
    if (!options.envelopeCrypto) throw new TypeError("envelopeCrypto is required");
    this._db = requireDatabase(options);
    this._crypto = options.envelopeCrypto;
    this._clock = options.clock || Date.now;
    this._lifecycleCoordinator =
      options.lifecycleCoordinator || new ProfileLifecycleCoordinator();
    this._maxEventsPerProfile = assertPositiveInteger(
      options.maxEventsPerProfile ?? DEFAULT_MAX_EVENTS_PER_PROFILE,
      "maxEventsPerProfile",
      1_000_000
    );
    this._maxFeedbackPerProfile = assertPositiveInteger(
      options.maxFeedbackPerProfile ?? DEFAULT_MAX_FEEDBACK_PER_PROFILE,
      "maxFeedbackPerProfile",
      1_000_000
    );
    this._maxImpressionsPerProfile = assertPositiveInteger(
      options.maxImpressionsPerProfile ?? DEFAULT_MAX_IMPRESSIONS_PER_PROFILE,
      "maxImpressionsPerProfile",
      1_000_000
    );
    this._maxSelectionsPerProfile = assertPositiveInteger(
      options.maxSelectionsPerProfile ?? DEFAULT_MAX_SELECTIONS_PER_PROFILE,
      "maxSelectionsPerProfile",
      100_000
    );
    this._retentionMs = assertPositiveInteger(
      options.retentionMs ?? DEFAULT_RETENTION_MS,
      "retentionMs",
      10 * 365 * 24 * 60 * 60 * 1000
    );

    this._profileStatus = prepareProfileStatus(this._db);
    this._activeDevice = this._db.prepare(`
      SELECT generation FROM devices
       WHERE profile_id = ? AND id = ? AND generation = ?
         AND revoked_at IS NULL AND expires_at > ?
    `);
  }

  async recordCompletion(input) {
    const profileId = assertIdentifier(input.profileId, "profile id");
    return this._lifecycleCoordinator.run(profileId, () =>
      withImmediateTransaction(this._db, () => {
        const profile = requireActiveProfile(this._profileStatus, profileId);
        if (
          input.historyGeneration !== undefined &&
          input.historyGeneration !== profile.history_generation
        ) {
          throw conflictError(
            "history_generation_changed",
            "history generation changed before completion recording"
          );
        }
        return recordCompletionInSqliteTransaction(
          this._db,
          { ...input, historyGeneration: profile.history_generation },
          this._clock,
          { maxEventsPerProfile: this._maxEventsPerProfile }
        );
      })
    );
  }

  async recordTelemetry(input) {
    const safe = assertPlainObject(input, "telemetry record");
    const profileId = assertIdentifier(safe.profileId, "profile id");
    const eventId = assertEventId(safe.eventId, "telemetry eventId");
    const deviceId = assertIdentifier(safe.deviceId, "device id");
    const deviceGeneration = safe.deviceGeneration === undefined
      ? null
      : assertPositiveInteger(safe.deviceGeneration, "deviceGeneration", Number.MAX_SAFE_INTEGER);
    const attemptId = assertOptionalUuid(safe.attemptId, "attemptId");
    const sessionId = assertIdentifier(safe.sessionId, "sessionId");
    const sessionRevision = assertPositiveInteger(
      safe.sessionRevision,
      "sessionRevision",
      Number.MAX_SAFE_INTEGER
    );
    const eventKind = assertBoundedString(safe.eventKind, "eventKind", 64);
    if (eventKind === "completion") {
      throw conflictError("telemetry_cannot_set_completion", "device telemetry cannot record completion");
    }
    const contentKey = safe.contentKey ? assertContentKey(safe.contentKey) : null;
    const canonicalIdentity = safe.canonicalIdentity === undefined || safe.canonicalIdentity === null
      ? null
      : assertOptionalObject(safe.canonicalIdentity, "canonicalIdentity");
    const providerId = safe.providerId ? assertBoundedString(safe.providerId, "providerId", 256) : null;
    const watchedMs = assertNonNegativeInteger(safe.watchedMs, "watchedMs");
    const durationMs = assertNonNegativeInteger(safe.durationMs, "durationMs");
    const requestDigest = assertDigest(safe.requestDigest, "requestDigest");
    const payload = assertPlainObject(safe.payload || {}, "telemetry payload");
    const outcomeClass = classifyIncompleteOutcome({
      ...payload,
      eventKind,
      watchedMs,
      durationMs,
    });

    return this._lifecycleCoordinator.run(profileId, () =>
      withImmediateTransaction(this._db, () => {
        const profile = requireActiveProfile(this._profileStatus, profileId);
        if (
          safe.historyGeneration !== undefined &&
          safe.historyGeneration !== profile.history_generation
        ) {
          throw conflictError(
            "history_generation_changed",
            "history generation changed before telemetry write"
          );
        }
        const now = readClock(this._clock);
        if (
          deviceGeneration !== null &&
          !this._activeDevice.get(profileId, deviceId, deviceGeneration, now)
        ) {
          throw conflictError(
            "device_generation_changed",
            "device binding changed before telemetry write"
          );
        }
        const existing = this._db
          .prepare("SELECT * FROM rec_behavioral_events WHERE profile_id = ? AND event_id = ?")
          .get(profileId, eventId);
        if (existing) {
          if (existing.request_digest !== requestDigest) {
            throw conflictError(
              "behavioral_event_conflict",
              "eventId is already bound to a different behavioral event payload"
            );
          }
          return { status: "duplicate", event: mapBehavioralEventRow(existing) };
        }

        this._db.prepare(`
          INSERT INTO rec_behavioral_events (
            profile_id, event_id, event_kind, source_origin, device_id, attempt_id,
            session_id, session_revision, history_generation, content_key, canonical_identity,
            provider_id, completed, outcome_class, watched_ms, duration_ms,
            request_digest, payload_json, created_at
          ) VALUES (?, ?, ?, 'device_telemetry', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
        `).run(
          profileId,
          eventId,
          eventKind,
          deviceId,
          attemptId,
          sessionId,
          sessionRevision,
          profile.history_generation,
          contentKey,
          canonicalIdentity === null
            ? null
            : stringifyJson(canonicalIdentity, "canonicalIdentity", 16 * 1024),
          providerId,
          outcomeClass,
          watchedMs,
          durationMs,
          requestDigest,
          stringifyJson(payload, "telemetry payload", 32 * 1024),
          now
        );

        trimProfileTable(this._db, "rec_behavioral_events", profileId, this._maxEventsPerProfile);
        const inserted = this._db
          .prepare("SELECT * FROM rec_behavioral_events WHERE profile_id = ? AND event_id = ?")
          .get(profileId, eventId);
        return { status: "recorded", event: mapBehavioralEventRow(inserted) };
      })
    );
  }

  async recordFeedback(input) {
    const safe = assertPlainObject(input, "feedback record");
    const profileId = assertIdentifier(safe.profileId, "profile id");
    const eventId = assertEventId(safe.eventId, "feedback eventId");
    const deviceId = safe.deviceId ? assertIdentifier(safe.deviceId, "device id") : null;
    const deviceGeneration = safe.deviceGeneration === undefined
      ? null
      : assertPositiveInteger(safe.deviceGeneration, "deviceGeneration", Number.MAX_SAFE_INTEGER);
    const itemId = assertBoundedString(safe.itemId, "itemId", 256);
    const feedback = assertBoundedString(safe.feedback, "feedback", 32);
    const canonicalIdentity = safe.canonicalIdentity === undefined || safe.canonicalIdentity === null
      ? null
      : assertOptionalObject(safe.canonicalIdentity, "canonicalIdentity");
    const snapshotId = safe.snapshotId ? assertBoundedString(safe.snapshotId, "snapshotId", 128) : null;
    const rowId = safe.rowId ? assertBoundedString(safe.rowId, "rowId", 128) : null;
    const position = safe.position === undefined || safe.position === null
      ? null
      : assertNonNegativeInteger(safe.position, "position", 10_000);
    const requestDigest = assertDigest(safe.requestDigest, "requestDigest");

    return this._lifecycleCoordinator.run(profileId, () =>
      withImmediateTransaction(this._db, () => {
        const profile = requireActiveProfile(this._profileStatus, profileId);
        if (
          safe.historyGeneration !== undefined &&
          safe.historyGeneration !== profile.history_generation
        ) {
          throw conflictError(
            "history_generation_changed",
            "history generation changed before feedback write"
          );
        }
        const now = readClock(this._clock);
        if (
          deviceId !== null &&
          deviceGeneration !== null &&
          !this._activeDevice.get(profileId, deviceId, deviceGeneration, now)
        ) {
          throw conflictError(
            "device_generation_changed",
            "device binding changed before feedback write"
          );
        }
        const existing = this._db
          .prepare("SELECT * FROM rec_feedback_events WHERE profile_id = ? AND event_id = ?")
          .get(profileId, eventId);
        if (existing) {
          if (existing.request_digest !== requestDigest) {
            throw conflictError(
              "behavioral_event_conflict",
              "eventId is already bound to a different feedback payload"
            );
          }
          return { status: "duplicate", event: mapFeedbackRow(existing) };
        }
        this._db.prepare(`
          INSERT INTO rec_feedback_events (
            profile_id, event_id, device_id, history_generation, item_id,
            canonical_identity, feedback, snapshot_id, row_id, position,
            request_digest, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          profileId,
          eventId,
          deviceId,
          profile.history_generation,
          itemId,
          canonicalIdentity === null
            ? null
            : stringifyJson(canonicalIdentity, "canonicalIdentity", 16 * 1024),
          feedback,
          snapshotId,
          rowId,
          position,
          requestDigest,
          now
        );
        trimProfileTable(this._db, "rec_feedback_events", profileId, this._maxFeedbackPerProfile);
        const inserted = this._db
          .prepare("SELECT * FROM rec_feedback_events WHERE profile_id = ? AND event_id = ?")
          .get(profileId, eventId);
        return { status: "recorded", event: mapFeedbackRow(inserted) };
      })
    );
  }

  async recordImpressions(input) {
    const safe = assertPlainObject(input, "impressions batch");
    const profileId = assertIdentifier(safe.profileId, "profile id");
    const deviceId = safe.deviceId ? assertIdentifier(safe.deviceId, "device id") : null;
    const deviceGeneration = safe.deviceGeneration === undefined
      ? null
      : assertPositiveInteger(safe.deviceGeneration, "deviceGeneration", Number.MAX_SAFE_INTEGER);
    if (!Array.isArray(safe.impressions) || safe.impressions.length === 0) {
      throw new TypeError("impressions must be a non-empty array");
    }

    return this._lifecycleCoordinator.run(profileId, () =>
      withImmediateTransaction(this._db, () => {
        const profile = requireActiveProfile(this._profileStatus, profileId);
        if (
          safe.historyGeneration !== undefined &&
          safe.historyGeneration !== profile.history_generation
        ) {
          throw conflictError(
            "history_generation_changed",
            "history generation changed before impressions write"
          );
        }
        const now = readClock(this._clock);
        if (
          deviceId !== null &&
          deviceGeneration !== null &&
          !this._activeDevice.get(profileId, deviceId, deviceGeneration, now)
        ) {
          throw conflictError(
            "device_generation_changed",
            "device binding changed before impressions write"
          );
        }

        const selectExisting = this._db.prepare(
          "SELECT request_digest FROM rec_impressions WHERE profile_id = ? AND event_id = ?"
        );
        const insertStmt = this._db.prepare(`
          INSERT INTO rec_impressions (
            profile_id, event_id, device_id, history_generation, snapshot_id,
            row_id, position, item_id, interaction, viewed_ms, request_digest, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        let recorded = 0;
        let duplicates = 0;
        for (const item of safe.impressions) {
          const eventId = assertEventId(item.eventId, "impression eventId");
          const digest = assertDigest(item.requestDigest, "impression requestDigest");
          const existing = selectExisting.get(profileId, eventId);
          if (existing) {
            if (existing.request_digest !== digest) {
              throw conflictError(
                "behavioral_event_conflict",
                "impression eventId is already bound to a different payload"
              );
            }
            duplicates += 1;
            continue;
          }
          insertStmt.run(
            profileId,
            eventId,
            deviceId,
            profile.history_generation,
            assertBoundedString(item.snapshotId, "snapshotId", 128),
            assertBoundedString(item.rowId, "rowId", 128),
            assertNonNegativeInteger(item.position, "position", 10_000),
            assertBoundedString(item.itemId, "itemId", 256),
            assertBoundedString(item.interaction, "interaction", 32),
            assertNonNegativeInteger(item.viewedMs ?? 0, "viewedMs"),
            digest,
            now
          );
          recorded += 1;
        }
        if (recorded > 0) {
          trimProfileTable(
            this._db,
            "rec_impressions",
            profileId,
            this._maxImpressionsPerProfile
          );
        }
        return { recorded, duplicates };
      })
    );
  }

  async listBehavioralEvents(profileId, options = {}) {
    const id = assertIdentifier(profileId, "profile id");
    const opts = assertPlainObject(options, "behavioral event list options");
    const limit = assertPositiveInteger(opts.limit ?? 100, "limit", 1000);
    const contentKey = opts.contentKey === undefined ? null : assertContentKey(opts.contentKey);
    const sessionId = opts.sessionId === undefined ? null : assertIdentifier(opts.sessionId, "sessionId");
    return withReadTransaction(this._db, () => {
      if (!isActiveProfile(this._profileStatus, id)) return [];
      const rows = this._db.prepare(`
        SELECT * FROM rec_behavioral_events
         WHERE profile_id = ?
           AND (? IS NULL OR content_key = ?)
           AND (? IS NULL OR session_id = ?)
         ORDER BY created_at DESC, id DESC
         LIMIT ?
      `).all(id, contentKey, contentKey, sessionId, sessionId, limit);
      return rows.map((row) => cloneJson(mapBehavioralEventRow(row)));
    });
  }

  async listFeedback(profileId, options = {}) {
    const id = assertIdentifier(profileId, "profile id");
    const opts = assertPlainObject(options, "feedback list options");
    const limit = assertPositiveInteger(opts.limit ?? 100, "limit", 1000);
    return withReadTransaction(this._db, () => {
      if (!isActiveProfile(this._profileStatus, id)) return [];
      return this._db.prepare(`
        SELECT * FROM rec_feedback_events
         WHERE profile_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?
      `).all(id, limit).map((row) => cloneJson(mapFeedbackRow(row)));
    });
  }

  async listImpressions(profileId, options = {}) {
    const id = assertIdentifier(profileId, "profile id");
    const opts = assertPlainObject(options, "impressions list options");
    const limit = assertPositiveInteger(opts.limit ?? 100, "limit", 1000);
    return withReadTransaction(this._db, () => {
      if (!isActiveProfile(this._profileStatus, id)) return [];
      return this._db.prepare(`
        SELECT * FROM rec_impressions
         WHERE profile_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?
      `).all(id, limit).map((row) => cloneJson(mapImpressionRow(row)));
    });
  }

  async saveSourceSelection(input) {
    const safe = assertPlainObject(input, "native source selection");
    const profileId = assertIdentifier(safe.profileId, "profile id");
    const deviceId = assertIdentifier(safe.deviceId, "device id");
    const queryId = assertIdentifier(safe.queryId, "queryId");
    const candidateId = assertIdentifier(safe.candidateId, "candidateId");
    const profileRevision = assertPositiveInteger(
      safe.profileRevision,
      "profileRevision",
      Number.MAX_SAFE_INTEGER
    );
    const deviceGeneration = assertPositiveInteger(
      safe.deviceGeneration,
      "deviceGeneration",
      Number.MAX_SAFE_INTEGER
    );
    const providerRevision = assertBoundedString(safe.providerRevision, "providerRevision", 128);
    const playbackGeneration = assertBoundedString(safe.playbackGeneration, "playbackGeneration", 128);
    const providerId = assertBoundedString(safe.providerId, "providerId", 256);
    const contentKey = assertContentKey(safe.contentKey);
    const transportPayload = assertPlainObject(safe.transportPayload, "transportPayload");

    return this._lifecycleCoordinator.run(profileId, () =>
      withImmediateTransaction(this._db, () => {
        const profile = requireActiveProfile(this._profileStatus, profileId);
        if (profile.revision !== profileRevision) {
          throw conflictError("profile_generation_changed", "profile revision changed");
        }
        const now = readClock(this._clock);
        if (!this._activeDevice.get(profileId, deviceId, deviceGeneration, now)) {
          throw conflictError("device_generation_changed", "device generation changed");
        }
        const expiresAt = safe.expiresAt !== undefined
          ? assertPositiveInteger(safe.expiresAt, "expiresAt", Number.MAX_SAFE_INTEGER)
          : now + DEFAULT_SELECTION_TTL_MS;
        if (expiresAt <= now) {
          throw new TypeError("expiresAt must be in the future");
        }
        const envelope = this._crypto.encryptJson(
          transportPayload,
          selectionPurpose(profileId, deviceId, queryId, candidateId)
        );
        const envelopeText = stringifyJson(envelope, "native source transport envelope", 262_144);
        this._db.prepare(`
          INSERT OR REPLACE INTO native_source_selections (
            profile_id, query_id, candidate_id, device_id, profile_revision,
            device_generation, provider_revision, playback_generation, provider_id,
            content_key, attempt_id, transport_envelope, expires_at, resolved_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?)
        `).run(
          profileId,
          queryId,
          candidateId,
          deviceId,
          profileRevision,
          deviceGeneration,
          providerRevision,
          playbackGeneration,
          providerId,
          contentKey,
          envelopeText,
          expiresAt,
          now
        );
        this._db.prepare(`
          DELETE FROM native_source_selections
           WHERE profile_id = ?
             AND (expires_at <= ? OR (query_id || ':' || candidate_id) NOT IN (
               SELECT query_id || ':' || candidate_id FROM native_source_selections
                WHERE profile_id = ?
                ORDER BY created_at DESC, query_id DESC, candidate_id DESC
                LIMIT ?
             ))
        `).run(profileId, now, profileId, this._maxSelectionsPerProfile);
        return { queryId, candidateId, expiresAt };
      })
    );
  }

  async resolveSourceSelection(input) {
    const safe = assertPlainObject(input, "source selection resolve");
    const profileId = assertIdentifier(safe.profileId, "profile id");
    const deviceId = assertIdentifier(safe.deviceId, "device id");
    const queryId = assertIdentifier(safe.queryId, "queryId");
    const candidateId = assertIdentifier(safe.candidateId, "candidateId");
    const attemptId = assertOptionalUuid(safe.attemptId, "attemptId");
    if (!attemptId) throw new TypeError("attemptId is required");
    const profileRevision = assertPositiveInteger(
      safe.profileRevision,
      "profileRevision",
      Number.MAX_SAFE_INTEGER
    );
    const deviceGeneration = assertPositiveInteger(
      safe.deviceGeneration,
      "deviceGeneration",
      Number.MAX_SAFE_INTEGER
    );
    const providerRevision = assertBoundedString(safe.providerRevision, "providerRevision", 128);
    const playbackGeneration = assertBoundedString(safe.playbackGeneration, "playbackGeneration", 128);

    return this._lifecycleCoordinator.run(profileId, () =>
      withImmediateTransaction(this._db, () => {
        const profile = requireActiveProfile(this._profileStatus, profileId);
        if (profile.revision !== profileRevision) {
          throw conflictError("profile_generation_changed", "profile revision changed");
        }
        const now = readClock(this._clock);
        if (!this._activeDevice.get(profileId, deviceId, deviceGeneration, now)) {
          throw conflictError("device_generation_changed", "device generation changed");
        }

        const row = this._db.prepare(`
          SELECT * FROM native_source_selections
           WHERE profile_id = ? AND query_id = ? AND candidate_id = ?
        `).get(profileId, queryId, candidateId);
        if (!row || row.device_id !== deviceId) {
          throw notFoundError("source_selection_not_found", "source candidate was not found");
        }
        if (
          row.profile_revision !== profileRevision ||
          row.device_generation !== deviceGeneration ||
          row.provider_revision !== providerRevision ||
          row.playback_generation !== playbackGeneration
        ) {
          throw conflictError("source_selection_stale", "source candidate is stale");
        }
        if (row.expires_at <= now) {
          throw goneError("source_selection_expired", "source candidate has expired");
        }

        const existingAttempt = this._db.prepare(`
          SELECT query_id, candidate_id FROM native_source_selections
           WHERE profile_id = ? AND device_id = ? AND attempt_id = ?
        `).get(profileId, deviceId, attemptId);
        if (
          existingAttempt &&
          (existingAttempt.query_id !== queryId || existingAttempt.candidate_id !== candidateId)
        ) {
          throw conflictError(
            "source_resolve_attempt_conflict",
            "attemptId is already bound to a different source candidate"
          );
        }
        if (row.attempt_id !== null && row.attempt_id !== attemptId) {
          throw conflictError(
            "source_selection_already_resolved",
            "source candidate was already resolved with a different attemptId"
          );
        }

        if (row.attempt_id === null) {
          this._db.prepare(`
            UPDATE native_source_selections
               SET attempt_id = ?, resolved_at = ?
             WHERE profile_id = ? AND query_id = ? AND candidate_id = ? AND attempt_id IS NULL
          `).run(attemptId, now, profileId, queryId, candidateId);
        }

        const envelope = parseJson(row.transport_envelope, "native source transport envelope");
        const payload = this._crypto.decryptJson(
          envelope,
          selectionPurpose(profileId, deviceId, queryId, candidateId)
        );
        return {
          queryId: row.query_id,
          candidateId: row.candidate_id,
          attemptId,
          providerId: row.provider_id,
          contentKey: row.content_key,
          expiresAt: row.expires_at,
          transport: cloneJson(payload.transport),
          fingerprints: cloneJson(payload.fingerprints),
        };
      })
    );
  }

  async purgeProfile(profileId) {
    const id = assertIdentifier(profileId, "profile id");
    return this._lifecycleCoordinator.run(id, () =>
      withImmediateTransaction(this._db, () => purgeBehavioralTablesInTransaction(this._db, id))
    );
  }

  async prune() {
    const now = readClock(this._clock);
    const cutoff = Math.max(0, now - this._retentionMs);
    return withImmediateTransaction(this._db, () => {
      const expiredSelections = this._db
        .prepare("DELETE FROM native_source_selections WHERE expires_at <= ?")
        .run(now).changes;
      const prunedEvents = this._db
        .prepare("DELETE FROM rec_behavioral_events WHERE created_at < ?")
        .run(cutoff).changes;
      const prunedFeedback = this._db
        .prepare("DELETE FROM rec_feedback_events WHERE created_at < ?")
        .run(cutoff).changes;
      const prunedImpressions = this._db
        .prepare("DELETE FROM rec_impressions WHERE created_at < ?")
        .run(cutoff).changes;
      return Object.freeze({
        expiredSelections,
        prunedEvents,
        prunedFeedback,
        prunedImpressions,
      });
    });
  }
}

class MemoryBehavioralEventsRepository {
  constructor(options = {}) {
    if (!options.envelopeCrypto) throw new TypeError("envelopeCrypto is required");
    this._crypto = options.envelopeCrypto;
    this._clock = options.clock || Date.now;
    this._lifecycleCoordinator =
      options.lifecycleCoordinator || new ProfileLifecycleCoordinator();
    this._getProfileBinding = options.getProfileBinding || (async (profileId) => ({
      id: profileId,
      status: "active",
      revision: 1,
      historyGeneration: 1,
    }));
    this._getHistoryGeneration = options.getHistoryGeneration || (async () => 1);
    this._isDeviceBindingActive = options.isDeviceBindingActive || (() => true);
    this._maxEventsPerProfile = assertPositiveInteger(
      options.maxEventsPerProfile ?? DEFAULT_MAX_EVENTS_PER_PROFILE,
      "maxEventsPerProfile",
      1_000_000
    );
    this._maxFeedbackPerProfile = assertPositiveInteger(
      options.maxFeedbackPerProfile ?? DEFAULT_MAX_FEEDBACK_PER_PROFILE,
      "maxFeedbackPerProfile",
      1_000_000
    );
    this._maxImpressionsPerProfile = assertPositiveInteger(
      options.maxImpressionsPerProfile ?? DEFAULT_MAX_IMPRESSIONS_PER_PROFILE,
      "maxImpressionsPerProfile",
      1_000_000
    );
    this._maxSelectionsPerProfile = assertPositiveInteger(
      options.maxSelectionsPerProfile ?? DEFAULT_MAX_SELECTIONS_PER_PROFILE,
      "maxSelectionsPerProfile",
      100_000
    );
    this._retentionMs = assertPositiveInteger(
      options.retentionMs ?? DEFAULT_RETENTION_MS,
      "retentionMs",
      10 * 365 * 24 * 60 * 60 * 1000
    );

    this._seq = 0;
    this._events = new Map();
    this._feedback = new Map();
    this._impressions = new Map();
    this._selections = new Map();
  }

  recordCompletionNow(input) {
    const profileId = assertIdentifier(input.profileId, "profile id");
    const grantId = assertIdentifier(input.grantId, "history grant id");
    const eventId = assertEventId("completion:" + grantId, "completion eventId");
    const deviceId = input.deviceId ? assertIdentifier(input.deviceId, "device id") : null;
    const attemptId = assertOptionalUuid(input.attemptId, "attemptId");
    const sessionId = input.sessionId ? assertIdentifier(input.sessionId, "session id") : null;
    const sessionRevision = input.sessionRevision === undefined || input.sessionRevision === null
      ? null
      : assertPositiveInteger(input.sessionRevision, "sessionRevision", Number.MAX_SAFE_INTEGER);
    const historyGeneration = assertPositiveInteger(
      input.historyGeneration,
      "historyGeneration",
      Number.MAX_SAFE_INTEGER
    );
    const contentKey = input.contentKey ? assertContentKey(input.contentKey) : null;
    const canonicalIdentity = input.canonicalIdentity === undefined || input.canonicalIdentity === null
      ? null
      : cloneJson(input.canonicalIdentity);
    const providerId = input.providerId ? assertBoundedString(input.providerId, "providerId", 256) : null;
    const watchedMs = assertNonNegativeInteger(input.watchedMs ?? 0, "watchedMs");
    const durationMs = assertNonNegativeInteger(input.durationMs ?? 0, "durationMs");
    const now = Number.isSafeInteger(input.createdAt) ? input.createdAt : readClock(this._clock);

    const payload = {
      derivedFrom: "accepted_history_completion",
      grantId,
      positionMs: assertNonNegativeInteger(input.positionMs ?? durationMs, "positionMs"),
      watchedMs,
      durationMs,
    };
    const digest = completionDigest({
      profileId,
      eventId,
      deviceId,
      attemptId,
      sessionId,
      historyGeneration,
      contentKey,
      watchedMs,
      durationMs,
    });
    const key = profileId + "\0" + eventId;
    const existing = this._events.get(key);
    if (existing) {
      if (existing.requestDigest !== digest) {
        throw conflictError(
          "behavioral_event_conflict",
          "completion behavioral event conflicts with an existing record"
        );
      }
      return { status: "duplicate", event: cloneJson(existing) };
    }
    const record = {
      id: ++this._seq,
      profileId,
      eventId,
      eventKind: "completion",
      sourceOrigin: "history_completion",
      deviceId,
      attemptId,
      sessionId,
      sessionRevision,
      historyGeneration,
      contentKey,
      canonicalIdentity,
      providerId,
      completed: true,
      outcomeClass: "completed",
      watchedMs,
      durationMs,
      requestDigest: digest,
      payload,
      createdAt: now,
    };
    this._events.set(key, record);
    this._trimMap(this._events, profileId, this._maxEventsPerProfile);
    return { status: "recorded", event: cloneJson(record) };
  }

  async recordCompletion(input) {
    const profileId = assertIdentifier(input.profileId, "profile id");
    return this._lifecycleCoordinator.run(profileId, async () => {
      const profile = await this._requireActiveProfile(profileId);
      const historyGeneration = await this._getHistoryGeneration(profileId);
      if (
        input.historyGeneration !== undefined &&
        input.historyGeneration !== historyGeneration
      ) {
        throw conflictError(
          "history_generation_changed",
          "history generation changed before completion recording"
        );
      }
      return this.recordCompletionNow({
        ...input,
        profileId: profile.id,
        historyGeneration: historyGeneration ?? 1,
      });
    });
  }

  async recordTelemetry(input) {
    const safe = assertPlainObject(input, "telemetry record");
    const profileId = assertIdentifier(safe.profileId, "profile id");
    const eventId = assertEventId(safe.eventId, "telemetry eventId");
    const deviceId = assertIdentifier(safe.deviceId, "device id");
    const deviceGeneration = safe.deviceGeneration === undefined
      ? null
      : assertPositiveInteger(safe.deviceGeneration, "deviceGeneration", Number.MAX_SAFE_INTEGER);
    const attemptId = assertOptionalUuid(safe.attemptId, "attemptId");
    const sessionId = assertIdentifier(safe.sessionId, "sessionId");
    const sessionRevision = assertPositiveInteger(
      safe.sessionRevision,
      "sessionRevision",
      Number.MAX_SAFE_INTEGER
    );
    const eventKind = assertBoundedString(safe.eventKind, "eventKind", 64);
    if (eventKind === "completion") {
      throw conflictError("telemetry_cannot_set_completion", "device telemetry cannot record completion");
    }
    const contentKey = safe.contentKey ? assertContentKey(safe.contentKey) : null;
    const canonicalIdentity = safe.canonicalIdentity === undefined || safe.canonicalIdentity === null
      ? null
      : cloneJson(safe.canonicalIdentity);
    const providerId = safe.providerId ? assertBoundedString(safe.providerId, "providerId", 256) : null;
    const watchedMs = assertNonNegativeInteger(safe.watchedMs, "watchedMs");
    const durationMs = assertNonNegativeInteger(safe.durationMs, "durationMs");
    const requestDigest = assertDigest(safe.requestDigest, "requestDigest");
    const payload = cloneJson(assertPlainObject(safe.payload || {}, "telemetry payload"));
    const outcomeClass = classifyIncompleteOutcome({
      ...payload,
      eventKind,
      watchedMs,
      durationMs,
    });

    return this._lifecycleCoordinator.run(profileId, async () => {
      await this._requireActiveProfile(profileId);
      const historyGeneration = await this._getHistoryGeneration(profileId);
      if (
        safe.historyGeneration !== undefined &&
        safe.historyGeneration !== historyGeneration
      ) {
        throw conflictError(
          "history_generation_changed",
          "history generation changed before telemetry write"
        );
      }
      if (
        deviceGeneration !== null &&
        !(await this._isDeviceBindingActive(profileId, deviceId, deviceGeneration))
      ) {
        throw conflictError(
          "device_generation_changed",
          "device binding changed before telemetry write"
        );
      }
      const key = profileId + "\0" + eventId;
      const existing = this._events.get(key);
      if (existing) {
        if (existing.requestDigest !== requestDigest) {
          throw conflictError(
            "behavioral_event_conflict",
            "eventId is already bound to a different behavioral event payload"
          );
        }
        return { status: "duplicate", event: cloneJson(existing) };
      }
      const record = {
        id: ++this._seq,
        profileId,
        eventId,
        eventKind,
        sourceOrigin: "device_telemetry",
        deviceId,
        attemptId,
        sessionId,
        sessionRevision,
        historyGeneration: historyGeneration ?? 1,
        contentKey,
        canonicalIdentity,
        providerId,
        completed: false,
        outcomeClass,
        watchedMs,
        durationMs,
        requestDigest,
        payload,
        createdAt: readClock(this._clock),
      };
      this._events.set(key, record);
      this._trimMap(this._events, profileId, this._maxEventsPerProfile);
      return { status: "recorded", event: cloneJson(record) };
    });
  }

  async recordFeedback(input) {
    const safe = assertPlainObject(input, "feedback record");
    const profileId = assertIdentifier(safe.profileId, "profile id");
    const eventId = assertEventId(safe.eventId, "feedback eventId");
    const deviceId = safe.deviceId ? assertIdentifier(safe.deviceId, "device id") : null;
    const deviceGeneration = safe.deviceGeneration === undefined
      ? null
      : assertPositiveInteger(safe.deviceGeneration, "deviceGeneration", Number.MAX_SAFE_INTEGER);
    const itemId = assertBoundedString(safe.itemId, "itemId", 256);
    const feedback = assertBoundedString(safe.feedback, "feedback", 32);
    const canonicalIdentity = safe.canonicalIdentity === undefined || safe.canonicalIdentity === null
      ? null
      : cloneJson(safe.canonicalIdentity);
    const snapshotId = safe.snapshotId ? assertBoundedString(safe.snapshotId, "snapshotId", 128) : null;
    const rowId = safe.rowId ? assertBoundedString(safe.rowId, "rowId", 128) : null;
    const position = safe.position === undefined || safe.position === null
      ? null
      : assertNonNegativeInteger(safe.position, "position", 10_000);
    const requestDigest = assertDigest(safe.requestDigest, "requestDigest");

    return this._lifecycleCoordinator.run(profileId, async () => {
      await this._requireActiveProfile(profileId);
      const historyGeneration = await this._getHistoryGeneration(profileId);
      if (
        safe.historyGeneration !== undefined &&
        safe.historyGeneration !== historyGeneration
      ) {
        throw conflictError(
          "history_generation_changed",
          "history generation changed before feedback write"
        );
      }
      if (
        deviceId !== null &&
        deviceGeneration !== null &&
        !(await this._isDeviceBindingActive(profileId, deviceId, deviceGeneration))
      ) {
        throw conflictError(
          "device_generation_changed",
          "device binding changed before feedback write"
        );
      }
      const key = profileId + "\0" + eventId;
      const existing = this._feedback.get(key);
      if (existing) {
        if (existing.requestDigest !== requestDigest) {
          throw conflictError(
            "behavioral_event_conflict",
            "eventId is already bound to a different feedback payload"
          );
        }
        return { status: "duplicate", event: cloneJson(existing) };
      }
      const record = {
        id: ++this._seq,
        profileId,
        eventId,
        deviceId,
        historyGeneration: historyGeneration ?? 1,
        itemId,
        canonicalIdentity,
        feedback,
        snapshotId,
        rowId,
        position,
        requestDigest,
        createdAt: readClock(this._clock),
      };
      this._feedback.set(key, record);
      this._trimMap(this._feedback, profileId, this._maxFeedbackPerProfile);
      return { status: "recorded", event: cloneJson(record) };
    });
  }

  async recordImpressions(input) {
    const safe = assertPlainObject(input, "impressions batch");
    const profileId = assertIdentifier(safe.profileId, "profile id");
    const deviceId = safe.deviceId ? assertIdentifier(safe.deviceId, "device id") : null;
    const deviceGeneration = safe.deviceGeneration === undefined
      ? null
      : assertPositiveInteger(safe.deviceGeneration, "deviceGeneration", Number.MAX_SAFE_INTEGER);
    if (!Array.isArray(safe.impressions) || safe.impressions.length === 0) {
      throw new TypeError("impressions must be a non-empty array");
    }

    return this._lifecycleCoordinator.run(profileId, async () => {
      await this._requireActiveProfile(profileId);
      const historyGeneration = await this._getHistoryGeneration(profileId);
      if (
        safe.historyGeneration !== undefined &&
        safe.historyGeneration !== historyGeneration
      ) {
        throw conflictError(
          "history_generation_changed",
          "history generation changed before impressions write"
        );
      }
      if (
        deviceId !== null &&
        deviceGeneration !== null &&
        !(await this._isDeviceBindingActive(profileId, deviceId, deviceGeneration))
      ) {
        throw conflictError(
          "device_generation_changed",
          "device binding changed before impressions write"
        );
      }
      const staged = [];
      const seenInBatch = new Map();
      let duplicates = 0;
      const now = readClock(this._clock);
      for (const item of safe.impressions) {
        const eventId = assertEventId(item.eventId, "impression eventId");
        const digest = assertDigest(item.requestDigest, "impression requestDigest");
        const key = profileId + "\0" + eventId;
        const existing = this._impressions.get(key) || seenInBatch.get(key);
        if (existing) {
          if (existing.requestDigest !== digest) {
            throw conflictError(
              "behavioral_event_conflict",
              "impression eventId is already bound to a different payload"
            );
          }
          duplicates += 1;
          continue;
        }
        const record = {
          id: ++this._seq,
          profileId,
          eventId,
          deviceId,
          historyGeneration: historyGeneration ?? 1,
          snapshotId: assertBoundedString(item.snapshotId, "snapshotId", 128),
          rowId: assertBoundedString(item.rowId, "rowId", 128),
          position: assertNonNegativeInteger(item.position, "position", 10_000),
          itemId: assertBoundedString(item.itemId, "itemId", 256),
          interaction: assertBoundedString(item.interaction, "interaction", 32),
          viewedMs: assertNonNegativeInteger(item.viewedMs ?? 0, "viewedMs"),
          requestDigest: digest,
          createdAt: now,
        };
        seenInBatch.set(key, record);
        staged.push([key, record]);
      }
      for (const [key, record] of staged) this._impressions.set(key, record);
      if (staged.length > 0) {
        this._trimMap(this._impressions, profileId, this._maxImpressionsPerProfile);
      }
      return { recorded: staged.length, duplicates };
    });
  }

  async listBehavioralEvents(profileId, options = {}) {
    const id = assertIdentifier(profileId, "profile id");
    const opts = assertPlainObject(options, "behavioral event list options");
    const limit = assertPositiveInteger(opts.limit ?? 100, "limit", 1000);
    const profile = await this._getProfileBinding(id);
    if (!profile || profile.status !== "active") return [];
    return Array.from(this._events.values())
      .filter(
        (record) =>
          record.profileId === id &&
          (opts.contentKey === undefined || record.contentKey === opts.contentKey) &&
          (opts.sessionId === undefined || record.sessionId === opts.sessionId)
      )
      .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
      .slice(0, limit)
      .map((record) => cloneJson(record));
  }

  async listFeedback(profileId, options = {}) {
    const id = assertIdentifier(profileId, "profile id");
    const opts = assertPlainObject(options, "feedback list options");
    const limit = assertPositiveInteger(opts.limit ?? 100, "limit", 1000);
    const profile = await this._getProfileBinding(id);
    if (!profile || profile.status !== "active") return [];
    return Array.from(this._feedback.values())
      .filter((record) => record.profileId === id)
      .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
      .slice(0, limit)
      .map((record) => cloneJson(record));
  }

  async listImpressions(profileId, options = {}) {
    const id = assertIdentifier(profileId, "profile id");
    const opts = assertPlainObject(options, "impressions list options");
    const limit = assertPositiveInteger(opts.limit ?? 100, "limit", 1000);
    const profile = await this._getProfileBinding(id);
    if (!profile || profile.status !== "active") return [];
    return Array.from(this._impressions.values())
      .filter((record) => record.profileId === id)
      .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
      .slice(0, limit)
      .map((record) => cloneJson(record));
  }

  async saveSourceSelection(input) {
    const safe = assertPlainObject(input, "native source selection");
    const profileId = assertIdentifier(safe.profileId, "profile id");
    const deviceId = assertIdentifier(safe.deviceId, "device id");
    const queryId = assertIdentifier(safe.queryId, "queryId");
    const candidateId = assertIdentifier(safe.candidateId, "candidateId");
    const profileRevision = assertPositiveInteger(
      safe.profileRevision,
      "profileRevision",
      Number.MAX_SAFE_INTEGER
    );
    const deviceGeneration = assertPositiveInteger(
      safe.deviceGeneration,
      "deviceGeneration",
      Number.MAX_SAFE_INTEGER
    );
    const providerRevision = assertBoundedString(safe.providerRevision, "providerRevision", 128);
    const playbackGeneration = assertBoundedString(safe.playbackGeneration, "playbackGeneration", 128);
    const providerId = assertBoundedString(safe.providerId, "providerId", 256);
    const contentKey = assertContentKey(safe.contentKey);
    const transportPayload = assertPlainObject(safe.transportPayload, "transportPayload");

    return this._lifecycleCoordinator.run(profileId, async () => {
      const profile = await this._requireActiveProfile(profileId);
      if (profile.revision !== profileRevision) {
        throw conflictError("profile_generation_changed", "profile revision changed");
      }
      if (!(await this._isDeviceBindingActive(profileId, deviceId, deviceGeneration))) {
        throw conflictError("device_generation_changed", "device generation changed");
      }
      const now = readClock(this._clock);
      const expiresAt = safe.expiresAt !== undefined
        ? assertPositiveInteger(safe.expiresAt, "expiresAt", Number.MAX_SAFE_INTEGER)
        : now + DEFAULT_SELECTION_TTL_MS;
      if (expiresAt <= now) {
        throw new TypeError("expiresAt must be in the future");
      }
      const transportEnvelope = this._crypto.encryptJson(
        transportPayload,
        selectionPurpose(profileId, deviceId, queryId, candidateId)
      );
      const key = profileId + "\0" + queryId + "\0" + candidateId;
      this._selections.set(key, {
        id: ++this._seq,
        profileId,
        queryId,
        candidateId,
        deviceId,
        profileRevision,
        deviceGeneration,
        providerRevision,
        playbackGeneration,
        providerId,
        contentKey,
        attemptId: null,
        transportEnvelope,
        expiresAt,
        resolvedAt: null,
        createdAt: now,
      });
      this._pruneSelectionsForProfile(profileId, now);
      return { queryId, candidateId, expiresAt };
    });
  }

  async resolveSourceSelection(input) {
    const safe = assertPlainObject(input, "source selection resolve");
    const profileId = assertIdentifier(safe.profileId, "profile id");
    const deviceId = assertIdentifier(safe.deviceId, "device id");
    const queryId = assertIdentifier(safe.queryId, "queryId");
    const candidateId = assertIdentifier(safe.candidateId, "candidateId");
    const attemptId = assertOptionalUuid(safe.attemptId, "attemptId");
    if (!attemptId) throw new TypeError("attemptId is required");
    const profileRevision = assertPositiveInteger(
      safe.profileRevision,
      "profileRevision",
      Number.MAX_SAFE_INTEGER
    );
    const deviceGeneration = assertPositiveInteger(
      safe.deviceGeneration,
      "deviceGeneration",
      Number.MAX_SAFE_INTEGER
    );
    const providerRevision = assertBoundedString(safe.providerRevision, "providerRevision", 128);
    const playbackGeneration = assertBoundedString(safe.playbackGeneration, "playbackGeneration", 128);

    return this._lifecycleCoordinator.run(profileId, async () => {
      const profile = await this._requireActiveProfile(profileId);
      if (profile.revision !== profileRevision) {
        throw conflictError("profile_generation_changed", "profile revision changed");
      }
      if (!(await this._isDeviceBindingActive(profileId, deviceId, deviceGeneration))) {
        throw conflictError("device_generation_changed", "device generation changed");
      }
      const now = readClock(this._clock);
      const key = profileId + "\0" + queryId + "\0" + candidateId;
      const row = this._selections.get(key);
      if (!row || row.deviceId !== deviceId) {
        throw notFoundError("source_selection_not_found", "source candidate was not found");
      }
      if (
        row.profileRevision !== profileRevision ||
        row.deviceGeneration !== deviceGeneration ||
        row.providerRevision !== providerRevision ||
        row.playbackGeneration !== playbackGeneration
      ) {
        throw conflictError("source_selection_stale", "source candidate is stale");
      }
      if (row.expiresAt <= now) {
        throw goneError("source_selection_expired", "source candidate has expired");
      }
      for (const candidate of this._selections.values()) {
        if (
          candidate.profileId === profileId &&
          candidate.deviceId === deviceId &&
          candidate.attemptId === attemptId &&
          (candidate.queryId !== queryId || candidate.candidateId !== candidateId)
        ) {
          throw conflictError(
            "source_resolve_attempt_conflict",
            "attemptId is already bound to a different source candidate"
          );
        }
      }
      if (row.attemptId !== null && row.attemptId !== attemptId) {
        throw conflictError(
          "source_selection_already_resolved",
          "source candidate was already resolved with a different attemptId"
        );
      }
      if (row.attemptId === null) {
        row.attemptId = attemptId;
        row.resolvedAt = now;
      }
      const payload = this._crypto.decryptJson(
        row.transportEnvelope,
        selectionPurpose(profileId, deviceId, queryId, candidateId)
      );
      return {
        queryId: row.queryId,
        candidateId: row.candidateId,
        attemptId,
        providerId: row.providerId,
        contentKey: row.contentKey,
        expiresAt: row.expiresAt,
        transport: cloneJson(payload.transport),
        fingerprints: cloneJson(payload.fingerprints),
      };
    });
  }

  snapshotProfileNow(profileId) {
    const id = assertIdentifier(profileId, "profile id");
    const capture = (map) =>
      Array.from(map.entries())
        .filter(([, record]) => record.profileId === id)
        .map(([key, record]) => [key, cloneJson(record)]);
    return {
      events: capture(this._events),
      feedback: capture(this._feedback),
      impressions: capture(this._impressions),
      selections: capture(this._selections),
    };
  }

  restoreProfileNow(profileId, snapshot) {
    const id = assertIdentifier(profileId, "profile id");
    this.eraseProfileNow(id);
    for (const [key, record] of snapshot.events) this._events.set(key, cloneJson(record));
    for (const [key, record] of snapshot.feedback) this._feedback.set(key, cloneJson(record));
    for (const [key, record] of snapshot.impressions) this._impressions.set(key, cloneJson(record));
    for (const [key, record] of snapshot.selections) this._selections.set(key, cloneJson(record));
  }

  eraseProfileNow(profileId) {
    const id = assertIdentifier(profileId, "profile id");
    let removed = 0;
    for (const map of [this._events, this._feedback, this._impressions, this._selections]) {
      for (const [key, record] of map) {
        if (record.profileId !== id) continue;
        map.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  async purgeProfile(profileId) {
    const id = assertIdentifier(profileId, "profile id");
    return this._lifecycleCoordinator.run(id, async () => this.eraseProfileNow(id));
  }

  async prune() {
    const now = readClock(this._clock);
    const cutoff = Math.max(0, now - this._retentionMs);
    let expiredSelections = 0;
    let prunedEvents = 0;
    let prunedFeedback = 0;
    let prunedImpressions = 0;
    for (const [key, record] of this._selections) {
      if (record.expiresAt <= now) {
        this._selections.delete(key);
        expiredSelections += 1;
      }
    }
    for (const [key, record] of this._events) {
      if (record.createdAt < cutoff) {
        this._events.delete(key);
        prunedEvents += 1;
      }
    }
    for (const [key, record] of this._feedback) {
      if (record.createdAt < cutoff) {
        this._feedback.delete(key);
        prunedFeedback += 1;
      }
    }
    for (const [key, record] of this._impressions) {
      if (record.createdAt < cutoff) {
        this._impressions.delete(key);
        prunedImpressions += 1;
      }
    }
    return Object.freeze({
      expiredSelections,
      prunedEvents,
      prunedFeedback,
      prunedImpressions,
    });
  }

  async _requireActiveProfile(profileId) {
    const profile = await this._getProfileBinding(profileId);
    if (!profile || profile.status !== "active") {
      throw codedError("profile_inactive", "profile is missing or inactive");
    }
    return profile;
  }

  _trimMap(map, profileId, maxRows) {
    const entries = Array.from(map.entries()).filter(([, record]) => record.profileId === profileId);
    if (entries.length <= maxRows) return;
    entries.sort((a, b) => b[1].createdAt - a[1].createdAt || b[1].id - a[1].id);
    for (const [key] of entries.slice(maxRows)) {
      map.delete(key);
    }
  }

  _pruneSelectionsForProfile(profileId, now) {
    const entries = [];
    for (const [key, record] of this._selections) {
      if (record.profileId !== profileId) continue;
      if (record.expiresAt <= now) {
        this._selections.delete(key);
      } else {
        entries.push([key, record]);
      }
    }
    if (entries.length <= this._maxSelectionsPerProfile) return;
    entries.sort((a, b) => b[1].createdAt - a[1].createdAt || b[1].id - a[1].id);
    for (const [key] of entries.slice(this._maxSelectionsPerProfile)) {
      this._selections.delete(key);
    }
  }
}

module.exports = {
  DEFAULT_MAX_EVENTS_PER_PROFILE,
  DEFAULT_MAX_FEEDBACK_PER_PROFILE,
  DEFAULT_MAX_IMPRESSIONS_PER_PROFILE,
  DEFAULT_MAX_SELECTIONS_PER_PROFILE,
  DEFAULT_RETENTION_MS,
  DEFAULT_SELECTION_TTL_MS,
  INCOMPLETE_OUTCOME_CLASSES,
  MemoryBehavioralEventsRepository,
  SqliteBehavioralEventsRepository,
  classifyIncompleteOutcome,
  purgeBehavioralTablesInTransaction,
  recordCompletionInSqliteTransaction,
};
