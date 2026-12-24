"use strict";

const crypto = require("node:crypto");
const { TextDecoder, types } = require("node:util");

const { CANONICAL_UUID_PATTERN } = require("./history-protocol");
const { normalizeCanonicalIdentity } = require("./history-service");
const { normalizeResourceRequest } = require("./stremio-transport");

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

const MAX_TELEMETRY_BYTES = 16 * 1024;
const MAX_SOURCE_QUERY_BYTES = 8 * 1024;
const MAX_SOURCE_RESOLVE_BYTES = 4 * 1024;
const MAX_HOME_FEEDBACK_BYTES = 4 * 1024;
const MAX_HOME_IMPRESSIONS_BYTES = 32 * 1024;
const MAX_IMPRESSIONS_BATCH = 100;
const MAX_HISTORY_CHANGES_LIMIT = 500;
const DEFAULT_HISTORY_CHANGES_LIMIT = 100;
const DEFAULT_FIRST_ACCEPTABLE_MS = 1200;
const DEFAULT_MAX_WAIT_MS = 8000;
const MIN_FIRST_ACCEPTABLE_MS = 50;
const MAX_FIRST_ACCEPTABLE_MS = 15_000;
const MIN_MAX_WAIT_MS = 100;
const MAX_MAX_WAIT_MS = 30_000;

const PROTOTYPE_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const IDENTIFIER_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const SHORT_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const ERROR_CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const LANGUAGE_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const NON_NEGATIVE_INT_STRING_PATTERN = /^(?:0|[1-9][0-9]{0,15})$/;

const FORBIDDEN_SECRET_KEY_PATTERN =
  /(?:^|_|-)(?:url|uri|href|headers?|cookies?|authorization|bearer|token|secret|password|passwd|credential|apikey|api_key|grant|rawresponse|raw_response|transport|proxyheaders)(?:$|_|-)/i;
const FORBIDDEN_URL_VALUE_PATTERN =
  /(?:[a-z][a-z0-9+.-]*:\/\/|^\/\/|\bmagnet:\?)/i;
const FORBIDDEN_SECRET_VALUE_PATTERN =
  /(?:\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}|\b(?:authorization|cookie|set-cookie|x-jumpgate-history-grant|x-api-key|proxy-authorization)\s*:|\b(?:hg1_|jg_)[A-Za-z0-9_-]{12,}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.)/i;

const TELEMETRY_EVENT_KINDS = Object.freeze([
  "playback_start",
  "playback_progress",
  "playback_stop",
  "playback_error",
  "playback_rebuffer",
  "source_switch",
  "audio_track_change",
  "subtitle_track_change",
  "output_observation",
]);
const TELEMETRY_EVENT_KIND_SET = new Set(TELEMETRY_EVENT_KINDS);

const ERROR_CATEGORIES = Object.freeze([
  "none",
  "network",
  "http",
  "decode",
  "codec_unsupported",
  "demux",
  "audio_sink",
  "timeout",
  "unknown",
]);
const ERROR_CATEGORY_SET = new Set(ERROR_CATEGORIES);

const STOP_REASONS = Object.freeze([
  "user_stop",
  "user_back",
  "source_switch",
  "playback_error",
  "eof",
  "app_background",
  "system_sleep",
  "power_off",
  "idle_timeout",
  "unknown",
]);
const STOP_REASON_SET = new Set(STOP_REASONS);

const EVIDENCE_SOURCES = Object.freeze([
  "kodi_player_probe",
  "coreelec_sysfs",
  "amlogic_hdmi",
  "android_mediacodec",
  "client_reported",
  "unknown",
]);
const EVIDENCE_SOURCE_SET = new Set(EVIDENCE_SOURCES);

const DEVICE_PROFILE_IDS = Object.freeze([
  "am6b-plus-p3i",
  "android-tv",
  "generic",
]);
const DEVICE_PROFILE_ID_SET = new Set(DEVICE_PROFILE_IDS);

const FEEDBACK_VALUES = Object.freeze([
  "love",
  "like",
  "dislike",
  "not_interested",
]);
const FEEDBACK_VALUE_SET = new Set(FEEDBACK_VALUES);

const IMPRESSION_INTERACTIONS = Object.freeze([
  "exposure",
  "focus",
  "click",
  "play_intent",
]);
const IMPRESSION_INTERACTION_SET = new Set(IMPRESSION_INTERACTIONS);

const OBSERVED_FORMAT_FIELDS = new Set([
  "videoCodec",
  "hdrFormat",
  "dvProfile",
  "dvEnhancementLayer",
  "audioCodec",
  "audioChannels",
  "audioAtmos",
  "width",
  "height",
  "fps",
  "evidenceSource",
]);

const VERIFIED_OUTPUT_FIELDS = new Set([
  "displayMode",
  "hdrActive",
  "dvActive",
  "dvMode",
  "audioPassthrough",
  "audioCodec",
  "audioChannels",
  "droppedFrames",
  "avSyncOffsetMs",
  "evidenceSource",
]);

const TELEMETRY_FIELDS = new Set([
  "schemaVersion",
  "eventId",
  "attemptId",
  "sessionId",
  "sessionRevision",
  "eventKind",
  "watchedMs",
  "durationMs",
  "positionMs",
  "startupMs",
  "rebufferCount",
  "rebufferMs",
  "userInitiatedStop",
  "replacedWithinMs",
  "switchedSource",
  "errorCode",
  "errorCategory",
  "stopReason",
  "observedFormat",
  "verifiedOutput",
  "clientTimestampMs",
]);

const TELEMETRY_REQUIRED = Object.freeze([
  "schemaVersion",
  "eventId",
  "attemptId",
  "sessionId",
  "sessionRevision",
  "eventKind",
  "watchedMs",
  "durationMs",
]);

const HISTORY_CHANGES_QUERY_FIELDS = new Set(["since", "limit"]);

const SOURCE_QUERY_FIELDS = new Set([
  "type",
  "id",
  "deviceProfile",
  "firstAcceptableMs",
  "maxWaitMs",
  "preferences",
  "display",
]);

const SOURCE_QUERY_PREFERENCE_FIELDS = new Set([
  "preferredAudioLanguages",
  "preferredSubtitleLanguages",
  "minResolutionHeight",
  "requireLosslessAudio",
  "allowHdr10PlusVs10",
  "allowLossyFallback",
]);

const SOURCE_QUERY_DISPLAY_FIELDS = new Set(["title", "year"]);

const SOURCE_RESOLVE_FIELDS = new Set(["queryId", "candidateId", "attemptId"]);

const HOME_FEEDBACK_FIELDS = new Set([
  "eventId",
  "itemId",
  "feedback",
  "canonicalIdentity",
  "snapshotId",
  "rowId",
  "position",
]);

const HOME_IMPRESSIONS_ROOT_FIELDS = new Set(["impressions"]);

const HOME_IMPRESSION_ITEM_FIELDS = new Set([
  "eventId",
  "snapshotId",
  "rowId",
  "position",
  "itemId",
  "interaction",
  "visible",
  "viewedMs",
]);

class ContractValidationError extends TypeError {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "ContractValidationError";
    this.code = code;
    this.status = status;
  }
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function assertPlainObject(value, name, code) {
  if (!value || typeof value !== "object" || Array.isArray(value) || types.isProxy(value)) {
    throw new ContractValidationError(code, name + " must be a plain object");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new ContractValidationError(code, name + " must be a plain object");
  }
  return value;
}

function assertNoPrototypePollution(value, name, code, depth = 0) {
  if (depth > 8) {
    throw new ContractValidationError(code, name + " exceeds maximum nesting depth");
  }
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) assertNoPrototypePollution(item, name, code, depth + 1);
    return;
  }
  assertPlainObject(value, name, code);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || PROTOTYPE_KEYS.has(key)) {
      throw new ContractValidationError(code, name + " contains a forbidden property");
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || descriptor.enumerable !== true || !hasOwn(descriptor, "value")) {
      throw new ContractValidationError(code, name + " contains an unsupported property");
    }
    assertNoPrototypePollution(descriptor.value, name, code, depth + 1);
  }
}

function assertExactKeys(value, allowed, required, name, code) {
  assertPlainObject(value, name, code);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || PROTOTYPE_KEYS.has(key) || !allowed.has(key)) {
      throw new ContractValidationError(code, name + " contains an unknown field");
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || descriptor.enumerable !== true || !hasOwn(descriptor, "value")) {
      throw new ContractValidationError(code, name + " contains an unsupported property");
    }
  }
  for (const key of required) {
    if (!hasOwn(value, key)) {
      throw new ContractValidationError(code, name + " is missing " + key);
    }
  }
  return value;
}

function assertNoSecretsOrUrls(value, name, code, depth = 0) {
  if (depth > 8) {
    throw new ContractValidationError(code, name + " exceeds maximum nesting depth");
  }
  if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") {
    return;
  }
  if (typeof value === "string") {
    if (FORBIDDEN_URL_VALUE_PATTERN.test(value) || FORBIDDEN_SECRET_VALUE_PATTERN.test(value)) {
      throw new ContractValidationError(code, name + " must not contain URLs, headers, or tokens");
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertNoSecretsOrUrls(item, name, code, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string" || PROTOTYPE_KEYS.has(key)) {
        throw new ContractValidationError(code, name + " contains a forbidden property");
      }
      if (FORBIDDEN_SECRET_KEY_PATTERN.test(key)) {
        throw new ContractValidationError(code, name + " contains a forbidden sensitive field");
      }
      assertNoSecretsOrUrls(value[key], name, code, depth + 1);
    }
  }
}

function digestPayload(domain, bytes) {
  return crypto
    .createHash("sha256")
    .update(domain, "utf8")
    .update("\0", "utf8")
    .update(bytes)
    .digest("hex");
}

function parseBoundedJsonBytes(rawBody, maximumBytes, name, code) {
  if (!Buffer.isBuffer(rawBody) && !(rawBody instanceof Uint8Array)) {
    throw new ContractValidationError(code, name + " must be raw UTF-8 JSON bytes");
  }
  const bytes = Buffer.from(rawBody);
  if (bytes.length === 0 || bytes.length > maximumBytes) {
    throw new ContractValidationError(code, name + " has an invalid byte size");
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new ContractValidationError(code, name + " must not contain a UTF-8 BOM");
  }
  let text;
  try {
    text = UTF8_DECODER.decode(bytes);
  } catch (_error) {
    throw new ContractValidationError(code, name + " is not valid UTF-8");
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_error) {
    throw new ContractValidationError(code, name + " is not valid JSON");
  }
  assertNoPrototypePollution(parsed, name, code);
  assertPlainObject(parsed, name, code);
  return { bytes, parsed };
}

function assertUuid(value, name, code) {
  if (typeof value !== "string" || !CANONICAL_UUID_PATTERN.test(value)) {
    throw new ContractValidationError(code, name + " must be a canonical lowercase UUID");
  }
  return value;
}

function assertBoundedString(value, name, code, maxLength, options = {}) {
  const allowEmpty = options.allowEmpty === true;
  if (
    typeof value !== "string" ||
    (!allowEmpty && value.length === 0) ||
    value.length > maxLength ||
    Buffer.byteLength(value, "utf8") > maxLength * 4 ||
    value.trim() !== value ||
    CONTROL_PATTERN.test(value)
  ) {
    throw new ContractValidationError(code, name + " is invalid");
  }
  if (options.pattern && !options.pattern.test(value)) {
    throw new ContractValidationError(code, name + " is invalid");
  }
  return value;
}

function assertNonNegativeInt(value, name, code, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new ContractValidationError(code, name + " is invalid");
  }
  return value;
}

function assertPositiveInt(value, name, code, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new ContractValidationError(code, name + " is invalid");
  }
  return value;
}

function assertBoolean(value, name, code) {
  if (typeof value !== "boolean") {
    throw new ContractValidationError(code, name + " must be a boolean");
  }
  return value;
}

function assertOptionalEnum(value, allowed, name, code, fallback = undefined) {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !allowed.has(value)) {
    throw new ContractValidationError(code, name + " is invalid");
  }
  return value;
}

function normalizeObservedFormat(value, code) {
  const input = assertExactKeys(value, OBSERVED_FORMAT_FIELDS, [], "observedFormat", code);
  const out = {};
  const stringSpecs = [
    ["videoCodec", 32, /^[a-z0-9_.-]{1,32}$/i],
    ["hdrFormat", 32, /^[a-z0-9_+.-]{1,32}$/i],
    ["dvProfile", 32, /^[a-z0-9_.-]{1,32}$/i],
    ["dvEnhancementLayer", 32, /^(?:fel|mel|none|unknown)$/],
    ["audioCodec", 32, /^[a-z0-9_+.-]{1,32}$/i],
    ["audioChannels", 16, /^[a-z0-9.]{1,16}$/i],
  ];
  for (const [field, maxLen, pattern] of stringSpecs) {
    if (hasOwn(input, field)) {
      out[field] = assertBoundedString(input[field], "observedFormat." + field, code, maxLen, {
        pattern,
      });
    }
  }
  if (hasOwn(input, "audioAtmos")) {
    out.audioAtmos = assertBoolean(input.audioAtmos, "observedFormat.audioAtmos", code);
  }
  if (hasOwn(input, "width")) {
    out.width = assertNonNegativeInt(input.width, "observedFormat.width", code, 16_384);
  }
  if (hasOwn(input, "height")) {
    out.height = assertNonNegativeInt(input.height, "observedFormat.height", code, 16_384);
  }
  if (hasOwn(input, "fps")) {
    if (typeof input.fps !== "number" || !Number.isFinite(input.fps) || input.fps < 0 || input.fps > 240) {
      throw new ContractValidationError(code, "observedFormat.fps is invalid");
    }
    out.fps = Number(input.fps.toFixed(3));
  }
  out.evidenceSource = assertOptionalEnum(
    input.evidenceSource,
    EVIDENCE_SOURCE_SET,
    "observedFormat.evidenceSource",
    code,
    "unknown"
  );
  return Object.freeze(out);
}

function normalizeVerifiedOutput(value, code) {
  const input = assertExactKeys(value, VERIFIED_OUTPUT_FIELDS, [], "verifiedOutput", code);
  const out = {};
  const stringSpecs = [
    ["displayMode", 64, /^[A-Za-z0-9_.x@:-]{1,64}$/],
    ["dvMode", 32, /^[a-z0-9_.-]{1,32}$/i],
    ["audioCodec", 32, /^[a-z0-9_+.-]{1,32}$/i],
    ["audioChannels", 16, /^[a-z0-9.]{1,16}$/i],
  ];
  for (const [field, maxLen, pattern] of stringSpecs) {
    if (hasOwn(input, field)) {
      out[field] = assertBoundedString(input[field], "verifiedOutput." + field, code, maxLen, {
        pattern,
      });
    }
  }
  for (const boolField of ["hdrActive", "dvActive", "audioPassthrough"]) {
    if (hasOwn(input, boolField)) {
      if (input[boolField] !== "unknown" && typeof input[boolField] !== "boolean") {
        throw new ContractValidationError(code, "verifiedOutput." + boolField + " is invalid");
      }
      out[boolField] = input[boolField];
    }
  }
  if (hasOwn(input, "droppedFrames")) {
    out.droppedFrames = assertNonNegativeInt(
      input.droppedFrames,
      "verifiedOutput.droppedFrames",
      code,
      10_000_000
    );
  }
  if (hasOwn(input, "avSyncOffsetMs")) {
    if (
      !Number.isSafeInteger(input.avSyncOffsetMs) ||
      input.avSyncOffsetMs < -60_000 ||
      input.avSyncOffsetMs > 60_000
    ) {
      throw new ContractValidationError(code, "verifiedOutput.avSyncOffsetMs is invalid");
    }
    out.avSyncOffsetMs = input.avSyncOffsetMs;
  }
  out.evidenceSource = assertOptionalEnum(
    input.evidenceSource,
    EVIDENCE_SOURCE_SET,
    "verifiedOutput.evidenceSource",
    code,
    "unknown"
  );
  return Object.freeze(out);
}

function parseHistoryChangesQuery(query) {
  const code = "invalid_history_changes_query";
  const input = query === undefined ? {} : assertPlainObject(query, "history changes query", code);
  assertExactKeys(input, HISTORY_CHANGES_QUERY_FIELDS, [], "history changes query", code);

  let since = 0;
  if (hasOwn(input, "since")) {
    const rawSince = input.since;
    if (typeof rawSince === "string") {
      if (!NON_NEGATIVE_INT_STRING_PATTERN.test(rawSince)) {
        throw new ContractValidationError(code, "since cursor is invalid");
      }
      since = Number(rawSince);
    } else if (typeof rawSince === "number") {
      since = rawSince;
    } else {
      throw new ContractValidationError(code, "since cursor is invalid");
    }
    assertNonNegativeInt(since, "since", code);
  }

  let limit = DEFAULT_HISTORY_CHANGES_LIMIT;
  if (hasOwn(input, "limit")) {
    const rawLimit = input.limit;
    if (typeof rawLimit === "string") {
      if (!/^[1-9][0-9]{0,3}$/.test(rawLimit)) {
        throw new ContractValidationError(code, "limit is invalid");
      }
      limit = Number(rawLimit);
    } else if (typeof rawLimit === "number") {
      limit = rawLimit;
    } else {
      throw new ContractValidationError(code, "limit is invalid");
    }
    assertPositiveInt(limit, "limit", code, MAX_HISTORY_CHANGES_LIMIT);
  }

  return Object.freeze({ since, limit });
}

function parsePlaybackTelemetryRequest(rawBody) {
  const code = "invalid_playback_telemetry";
  const { bytes, parsed } = parseBoundedJsonBytes(
    rawBody,
    MAX_TELEMETRY_BYTES,
    "playback telemetry body",
    code
  );
  assertExactKeys(parsed, TELEMETRY_FIELDS, TELEMETRY_REQUIRED, "playback telemetry body", code);
  assertNoSecretsOrUrls(parsed, "playback telemetry body", code);

  if (parsed.schemaVersion !== 1) {
    throw new ContractValidationError(code, "schemaVersion must be 1");
  }
  const eventId = assertUuid(parsed.eventId, "eventId", code);
  const attemptId = assertUuid(parsed.attemptId, "attemptId", code);
  const sessionId = assertBoundedString(parsed.sessionId, "sessionId", code, 128, {
    pattern: IDENTIFIER_PATTERN,
  });
  const sessionRevision = assertPositiveInt(parsed.sessionRevision, "sessionRevision", code);
  const eventKind = assertOptionalEnum(parsed.eventKind, TELEMETRY_EVENT_KIND_SET, "eventKind", code);
  const watchedMs = assertNonNegativeInt(parsed.watchedMs, "watchedMs", code);
  const durationMs = assertNonNegativeInt(parsed.durationMs, "durationMs", code);

  const normalized = {
    schemaVersion: 1,
    eventId,
    attemptId,
    sessionId,
    sessionRevision,
    eventKind,
    watchedMs,
    durationMs,
  };

  if (hasOwn(parsed, "positionMs")) {
    const positionMs = assertNonNegativeInt(parsed.positionMs, "positionMs", code);
    if (durationMs > 0 && positionMs > durationMs) {
      throw new ContractValidationError(code, "positionMs cannot exceed durationMs");
    }
    normalized.positionMs = positionMs;
  }
  if (durationMs > 0 && watchedMs > durationMs * 4) {
    throw new ContractValidationError(code, "watchedMs exceeds reasonable duration bound");
  }
  if (hasOwn(parsed, "startupMs")) {
    normalized.startupMs = assertNonNegativeInt(parsed.startupMs, "startupMs", code, 600_000);
  }
  if (hasOwn(parsed, "rebufferCount")) {
    normalized.rebufferCount = assertNonNegativeInt(parsed.rebufferCount, "rebufferCount", code, 10_000);
  }
  if (hasOwn(parsed, "rebufferMs")) {
    normalized.rebufferMs = assertNonNegativeInt(parsed.rebufferMs, "rebufferMs", code, 86_400_000);
  }
  if (hasOwn(parsed, "userInitiatedStop")) {
    normalized.userInitiatedStop = assertBoolean(parsed.userInitiatedStop, "userInitiatedStop", code);
  }
  if (hasOwn(parsed, "replacedWithinMs")) {
    normalized.replacedWithinMs = assertNonNegativeInt(
      parsed.replacedWithinMs,
      "replacedWithinMs",
      code,
      3_600_000
    );
  }
  if (hasOwn(parsed, "switchedSource")) {
    normalized.switchedSource = assertBoolean(parsed.switchedSource, "switchedSource", code);
  }
  if (hasOwn(parsed, "errorCode")) {
    normalized.errorCode = assertBoundedString(parsed.errorCode, "errorCode", code, 64, {
      pattern: ERROR_CODE_PATTERN,
    });
  }
  if (hasOwn(parsed, "errorCategory")) {
    normalized.errorCategory = assertOptionalEnum(
      parsed.errorCategory,
      ERROR_CATEGORY_SET,
      "errorCategory",
      code
    );
  }
  if (hasOwn(parsed, "stopReason")) {
    normalized.stopReason = assertOptionalEnum(parsed.stopReason, STOP_REASON_SET, "stopReason", code);
  }
  if (hasOwn(parsed, "observedFormat")) {
    normalized.observedFormat = normalizeObservedFormat(parsed.observedFormat, code);
  }
  if (hasOwn(parsed, "verifiedOutput")) {
    normalized.verifiedOutput = normalizeVerifiedOutput(parsed.verifiedOutput, code);
  }
  if (hasOwn(parsed, "clientTimestampMs")) {
    normalized.clientTimestampMs = assertNonNegativeInt(
      parsed.clientTimestampMs,
      "clientTimestampMs",
      code,
      8_640_000_000_000_000
    );
  }

  return Object.freeze({
    telemetry: Object.freeze(normalized),
    requestDigest: digestPayload("jumpgate-playback-telemetry:v1", bytes),
  });
}

function normalizeLanguageArray(value, name, code) {
  if (!Array.isArray(value) || value.length > 8) {
    throw new ContractValidationError(code, name + " must be an array of at most 8 languages");
  }
  const seen = new Set();
  const normalized = [];
  for (const item of value) {
    const lang = assertBoundedString(item, name + " entry", code, 16, {
      pattern: LANGUAGE_PATTERN,
    }).toLowerCase();
    if (!seen.has(lang)) {
      seen.add(lang);
      normalized.push(lang);
    }
  }
  return Object.freeze(normalized);
}

function parseSourceQueryStreamRequest(rawBody) {
  const code = "invalid_source_query_request";
  const { bytes, parsed } = parseBoundedJsonBytes(
    rawBody,
    MAX_SOURCE_QUERY_BYTES,
    "source query-stream body",
    code
  );
  assertExactKeys(parsed, SOURCE_QUERY_FIELDS, ["type", "id"], "source query-stream body", code);
  assertNoSecretsOrUrls(parsed, "source query-stream body", code);

  if (parsed.type !== "movie" && parsed.type !== "series") {
    throw new ContractValidationError(code, "type must be movie or series");
  }
  const id = assertBoundedString(parsed.id, "id", code, 256);
  let resourceRequest;
  try {
    resourceRequest = normalizeResourceRequest({
      resource: "stream",
      type: parsed.type,
      id,
    });
  } catch (_error) {
    throw new ContractValidationError(code, "content selector is invalid");
  }

  const deviceProfile = assertOptionalEnum(
    parsed.deviceProfile,
    DEVICE_PROFILE_ID_SET,
    "deviceProfile",
    code,
    "am6b-plus-p3i"
  );
  const firstAcceptableMs = hasOwn(parsed, "firstAcceptableMs")
    ? assertPositiveInt(
        parsed.firstAcceptableMs,
        "firstAcceptableMs",
        code,
        MAX_FIRST_ACCEPTABLE_MS
      )
    : DEFAULT_FIRST_ACCEPTABLE_MS;
  if (firstAcceptableMs < MIN_FIRST_ACCEPTABLE_MS) {
    throw new ContractValidationError(code, "firstAcceptableMs is below minimum");
  }
  const maxWaitMs = hasOwn(parsed, "maxWaitMs")
    ? assertPositiveInt(parsed.maxWaitMs, "maxWaitMs", code, MAX_MAX_WAIT_MS)
    : Math.max(DEFAULT_MAX_WAIT_MS, firstAcceptableMs);
  if (maxWaitMs < MIN_MAX_WAIT_MS || maxWaitMs < firstAcceptableMs) {
    throw new ContractValidationError(code, "maxWaitMs must be >= firstAcceptableMs");
  }

  const preferences = {};
  if (hasOwn(parsed, "preferences")) {
    const rawPrefs = assertExactKeys(
      parsed.preferences,
      SOURCE_QUERY_PREFERENCE_FIELDS,
      [],
      "preferences",
      code
    );
    if (hasOwn(rawPrefs, "preferredAudioLanguages")) {
      preferences.preferredAudioLanguages = normalizeLanguageArray(
        rawPrefs.preferredAudioLanguages,
        "preferences.preferredAudioLanguages",
        code
      );
    }
    if (hasOwn(rawPrefs, "preferredSubtitleLanguages")) {
      preferences.preferredSubtitleLanguages = normalizeLanguageArray(
        rawPrefs.preferredSubtitleLanguages,
        "preferences.preferredSubtitleLanguages",
        code
      );
    }
    if (hasOwn(rawPrefs, "minResolutionHeight")) {
      const height = assertPositiveInt(
        rawPrefs.minResolutionHeight,
        "preferences.minResolutionHeight",
        code,
        4320
      );
      if (height < 480) {
        throw new ContractValidationError(code, "preferences.minResolutionHeight is invalid");
      }
      preferences.minResolutionHeight = height;
    }
    if (hasOwn(rawPrefs, "requireLosslessAudio")) {
      preferences.requireLosslessAudio = assertBoolean(
        rawPrefs.requireLosslessAudio,
        "preferences.requireLosslessAudio",
        code
      );
    }
    if (hasOwn(rawPrefs, "allowHdr10PlusVs10")) {
      preferences.allowHdr10PlusVs10 = assertBoolean(
        rawPrefs.allowHdr10PlusVs10,
        "preferences.allowHdr10PlusVs10",
        code
      );
    }
    if (hasOwn(rawPrefs, "allowLossyFallback")) {
      preferences.allowLossyFallback = assertBoolean(
        rawPrefs.allowLossyFallback,
        "preferences.allowLossyFallback",
        code
      );
    }
  }

  const display = {};
  if (hasOwn(parsed, "display")) {
    const rawDisplay = assertExactKeys(
      parsed.display,
      SOURCE_QUERY_DISPLAY_FIELDS,
      [],
      "display",
      code
    );
    if (hasOwn(rawDisplay, "title")) {
      display.title = assertBoundedString(rawDisplay.title, "display.title", code, 256, {
        allowEmpty: true,
      });
    }
    if (hasOwn(rawDisplay, "year")) {
      display.year = assertPositiveInt(rawDisplay.year, "display.year", code, 9999);
    }
  }

  return Object.freeze({
    request: resourceRequest,
    deviceProfile,
    firstAcceptableMs,
    maxWaitMs,
    preferences: Object.freeze(preferences),
    display: Object.freeze(display),
    requestDigest: digestPayload("jumpgate-source-query-stream:v1", bytes),
  });
}

function parseSourceResolveRequest(rawBody) {
  const code = "invalid_source_resolve_request";
  const { bytes, parsed } = parseBoundedJsonBytes(
    rawBody,
    MAX_SOURCE_RESOLVE_BYTES,
    "source resolve body",
    code
  );
  assertExactKeys(
    parsed,
    SOURCE_RESOLVE_FIELDS,
    ["queryId", "candidateId", "attemptId"],
    "source resolve body",
    code
  );
  const queryId = assertBoundedString(parsed.queryId, "queryId", code, 128, {
    pattern: IDENTIFIER_PATTERN,
  });
  const candidateId = assertBoundedString(parsed.candidateId, "candidateId", code, 128, {
    pattern: IDENTIFIER_PATTERN,
  });
  const attemptId = assertUuid(parsed.attemptId, "attemptId", code);

  return Object.freeze({
    queryId,
    candidateId,
    attemptId,
    requestDigest: digestPayload("jumpgate-source-resolve:v1", bytes),
  });
}

function parseHomeFeedbackRequest(rawBody) {
  const code = "invalid_home_feedback_request";
  const { bytes, parsed } = parseBoundedJsonBytes(
    rawBody,
    MAX_HOME_FEEDBACK_BYTES,
    "home feedback body",
    code
  );
  assertExactKeys(
    parsed,
    HOME_FEEDBACK_FIELDS,
    ["eventId", "itemId", "feedback"],
    "home feedback body",
    code
  );
  assertNoSecretsOrUrls(parsed, "home feedback body", code);

  const eventId = assertUuid(parsed.eventId, "eventId", code);
  const itemId = assertBoundedString(parsed.itemId, "itemId", code, 256);
  const feedback = assertOptionalEnum(parsed.feedback, FEEDBACK_VALUE_SET, "feedback", code);

  let canonicalIdentity = null;
  if (hasOwn(parsed, "canonicalIdentity") && parsed.canonicalIdentity !== null) {
    try {
      canonicalIdentity = normalizeCanonicalIdentity(parsed.canonicalIdentity);
    } catch (_error) {
      throw new ContractValidationError(code, "canonicalIdentity is invalid");
    }
  }

  const snapshotId = hasOwn(parsed, "snapshotId") && parsed.snapshotId !== null
    ? assertBoundedString(parsed.snapshotId, "snapshotId", code, 128, { pattern: SHORT_ID_PATTERN })
    : null;
  const rowId = hasOwn(parsed, "rowId") && parsed.rowId !== null
    ? assertBoundedString(parsed.rowId, "rowId", code, 128, { pattern: SHORT_ID_PATTERN })
    : null;
  const position = hasOwn(parsed, "position") && parsed.position !== null
    ? assertNonNegativeInt(parsed.position, "position", code, 10_000)
    : null;

  return Object.freeze({
    eventId,
    itemId,
    feedback,
    canonicalIdentity,
    snapshotId,
    rowId,
    position,
    requestDigest: digestPayload("jumpgate-home-feedback:v1", bytes),
  });
}

function parseHomeImpressionsRequest(rawBody) {
  const code = "invalid_home_impressions_request";
  const { parsed } = parseBoundedJsonBytes(
    rawBody,
    MAX_HOME_IMPRESSIONS_BYTES,
    "home impressions body",
    code
  );
  assertExactKeys(
    parsed,
    HOME_IMPRESSIONS_ROOT_FIELDS,
    ["impressions"],
    "home impressions body",
    code
  );
  assertNoSecretsOrUrls(parsed, "home impressions body", code);

  if (
    !Array.isArray(parsed.impressions) ||
    parsed.impressions.length === 0 ||
    parsed.impressions.length > MAX_IMPRESSIONS_BATCH
  ) {
    throw new ContractValidationError(
      code,
      "impressions must be a non-empty array of at most " + MAX_IMPRESSIONS_BATCH + " items"
    );
  }

  const impressions = parsed.impressions.map((item, index) => {
    const label = "impressions[" + index + "]";
    assertExactKeys(
      item,
      HOME_IMPRESSION_ITEM_FIELDS,
      ["eventId", "snapshotId", "rowId", "position", "itemId", "interaction", "visible"],
      label,
      code
    );
    const visible = assertBoolean(item.visible, label + ".visible", code);
    if (visible !== true) {
      throw new ContractValidationError(code, label + " must represent an on-screen exposure");
    }
    const eventId = assertUuid(item.eventId, label + ".eventId", code);
    const snapshotId = assertBoundedString(item.snapshotId, label + ".snapshotId", code, 128, {
      pattern: SHORT_ID_PATTERN,
    });
    const rowId = assertBoundedString(item.rowId, label + ".rowId", code, 128, {
      pattern: SHORT_ID_PATTERN,
    });
    const position = assertNonNegativeInt(item.position, label + ".position", code, 10_000);
    const itemId = assertBoundedString(item.itemId, label + ".itemId", code, 256);
    const interaction = assertOptionalEnum(
      item.interaction,
      IMPRESSION_INTERACTION_SET,
      label + ".interaction",
      code
    );
    const viewedMs = hasOwn(item, "viewedMs")
      ? assertNonNegativeInt(item.viewedMs, label + ".viewedMs", code, 86_400_000)
      : 0;
    const canonicalItem = {
      eventId,
      snapshotId,
      rowId,
      position,
      itemId,
      interaction,
      viewedMs,
    };
    const itemDigest = digestPayload(
      "jumpgate-home-impression-item:v1",
      Buffer.from(JSON.stringify(canonicalItem), "utf8")
    );
    return Object.freeze({
      ...canonicalItem,
      requestDigest: itemDigest,
    });
  });

  return Object.freeze({ impressions: Object.freeze(impressions) });
}

module.exports = {
  ContractValidationError,
  DEFAULT_FIRST_ACCEPTABLE_MS,
  DEFAULT_HISTORY_CHANGES_LIMIT,
  DEFAULT_MAX_WAIT_MS,
  DEVICE_PROFILE_IDS,
  ERROR_CATEGORIES,
  EVIDENCE_SOURCES,
  FEEDBACK_VALUES,
  IMPRESSION_INTERACTIONS,
  MAX_HISTORY_CHANGES_LIMIT,
  MAX_HOME_FEEDBACK_BYTES,
  MAX_HOME_IMPRESSIONS_BYTES,
  MAX_IMPRESSIONS_BATCH,
  MAX_SOURCE_QUERY_BYTES,
  MAX_SOURCE_RESOLVE_BYTES,
  MAX_TELEMETRY_BYTES,
  STOP_REASONS,
  TELEMETRY_EVENT_KINDS,
  assertExactKeys,
  assertNoSecretsOrUrls,
  parseBoundedJsonBytes,
  parseHistoryChangesQuery,
  parseHomeFeedbackRequest,
  parseHomeImpressionsRequest,
  parsePlaybackTelemetryRequest,
  parseSourceQueryStreamRequest,
  parseSourceResolveRequest,
};
