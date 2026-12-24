"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");

const {
  ContractValidationError,
  parseHistoryChangesQuery,
  parseHomeFeedbackRequest,
  parseHomeImpressionsRequest,
  parsePlaybackTelemetryRequest,
  parseSourceQueryStreamRequest,
  parseSourceResolveRequest,
} = require("../lib/appliance-contracts");
const {
  buildCandidateSummary,
  extractSafeTransportPayload,
  inspectAdvertisedQuality,
  rankSourcesForDevice,
} = require("../lib/am6b-source-ranker");
const { ProviderCollectionCoordinator } = require("../lib/provider-collection-coordinator");
const { ProviderGatewayService } = require("../lib/provider-gateway-service");
const {
  SourceContextStore,
  fingerprintStream,
  hashOpaqueValue,
} = require("../lib/source-context");
const { EnvelopeCrypto } = require("../lib/storage/envelope-crypto");
const { TokenService } = require("../lib/storage/token-service");
const {
  INCOMPLETE_OUTCOME_CLASSES,
  classifyIncompleteOutcome,
} = require("../lib/storage/sqlite/behavioral-events");
const { createSqliteRepositories } = require("../lib/storage/sqlite");

let Database = null;
try {
  Database = require("better-sqlite3");
} catch (_error) {
  // Optional in environments without native SQLite build.
}

function sqliteTest(name, fn) {
  test(name, { skip: Database ? false : "better-sqlite3 is not installed" }, fn);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sqlitePrimitives(seed = 1) {
  const tokenPepper = Buffer.alloc(32, seed);
  const key = Buffer.alloc(32, seed + 10);
  return {
    tokenService: new TokenService({ pepper: tokenPepper }),
    envelopeCrypto: new EnvelopeCrypto({
      primaryKeyId: "k1",
      keys: new Map([["k1", key]]),
    }),
  };
}

function createSqliteFixture(t, seed = 1) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jumpgate-appliance-sqlite-"));
  const dbPath = path.join(dir, "appliance.sqlite3");
  const now = { value: 1_700_000_000_000 };
  const repositories = createSqliteRepositories({
    filename: dbPath,
    ...sqlitePrimitives(seed),
    clock: () => now.value,
  });
  t.after(() => {
    repositories.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { repositories, database: repositories.database, now };
}

// ============================================================================
// 1. Contract Validators (lib/appliance-contracts.js)
// ============================================================================

test("appliance-contracts enforces strict byte bounds, exact keys, prototype safety, and secret/URL rejection", () => {
  const validTelemetry = {
    schemaVersion: 1,
    eventId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    sessionId: "hgs_1234567890abcdef",
    sessionRevision: 1,
    eventKind: "playback_stop",
    watchedMs: 120_000,
    durationMs: 7_200_000,
    positionMs: 120_000,
    userInitiatedStop: true,
    stopReason: "user_stop",
    observedFormat: {
      videoCodec: "hevc",
      hdrFormat: "dv",
      dvProfile: "p7",
      dvEnhancementLayer: "unknown",
      audioCodec: "truehd",
      audioChannels: "7.1",
      audioAtmos: true,
      width: 3840,
      height: 2160,
      fps: 23.976,
      evidenceSource: "kodi_player_probe",
    },
    verifiedOutput: {
      displayMode: "3840x2160@23.976",
      hdrActive: true,
      dvActive: true,
      dvMode: "unknown",
      audioPassthrough: true,
      audioCodec: "truehd",
      audioChannels: "7.1",
      droppedFrames: 0,
      avSyncOffsetMs: 0,
      evidenceSource: "coreelec_sysfs",
    },
  };
  const parsed = parsePlaybackTelemetryRequest(Buffer.from(JSON.stringify(validTelemetry), "utf8"));
  assert.equal(parsed.telemetry.eventKind, "playback_stop");
  assert.match(parsed.requestDigest, /^[a-f0-9]{64}$/);

  // Telemetry MUST NOT accept completed or profile/title overrides or unknown keys
  for (const badPayload of [
    { ...validTelemetry, completed: true },
    { ...validTelemetry, profileId: "profile_forged" },
    { ...validTelemetry, extraField: "nope" },
    { ...validTelemetry, errorCode: "https://evil.example/stream.mkv" },
    { ...validTelemetry, observedFormat: { videoCodec: "Bearer secret_token_12345678" } },
  ]) {
    assert.throws(
      () => parsePlaybackTelemetryRequest(Buffer.from(JSON.stringify(badPayload), "utf8")),
      (err) => err instanceof ContractValidationError && err.code === "invalid_playback_telemetry"
    );
  }

  // Raw prototype pollution key in JSON is rejected
  const protoJson = Buffer.from(
    '{"schemaVersion":1,"eventId":"' +
      crypto.randomUUID() +
      '","attemptId":"' +
      crypto.randomUUID() +
      '","sessionId":"hgs_1234567890abcdef","sessionRevision":1,"eventKind":"playback_start","watchedMs":0,"durationMs":0,"__proto__":{"polluted":true}}',
    "utf8"
  );
  assert.throws(
    () => parsePlaybackTelemetryRequest(protoJson),
    (err) => err instanceof ContractValidationError
  );

  // UTF-8 BOM and invalid UTF-8 rejected
  assert.throws(
    () =>
      parsePlaybackTelemetryRequest(
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(validTelemetry))])
      ),
    (err) => err instanceof ContractValidationError
  );
  assert.throws(
    () => parsePlaybackTelemetryRequest(Buffer.from([0xff, 0xfe, 0x7b, 0x7d])),
    (err) => err instanceof ContractValidationError
  );

  // History changes query parser
  assert.deepEqual(parseHistoryChangesQuery({}), { since: 0, limit: 100 });
  assert.deepEqual(parseHistoryChangesQuery({ since: "42", limit: "25" }), { since: 42, limit: 25 });
  assert.throws(() => parseHistoryChangesQuery({ since: "-1" }), ContractValidationError);
  assert.throws(() => parseHistoryChangesQuery({ unknown: "1" }), ContractValidationError);

  // Source query-stream validation
  const queryReq = parseSourceQueryStreamRequest(
    Buffer.from(
      JSON.stringify({
        type: "movie",
        id: "tt0133093",
        deviceProfile: "am6b-plus-p3i",
        firstAcceptableMs: 500,
        maxWaitMs: 3000,
        preferences: {
          preferredAudioLanguages: ["en"],
          minResolutionHeight: 2160,
          requireLosslessAudio: true,
        },
      }),
      "utf8"
    )
  );
  assert.equal(queryReq.deviceProfile, "am6b-plus-p3i");
  assert.throws(
    () =>
      parseSourceQueryStreamRequest(
        Buffer.from(
          JSON.stringify({
            type: "movie",
            id: "tt0133093",
            firstAcceptableMs: 2000,
            maxWaitMs: 500,
          }),
          "utf8"
        )
      ),
    ContractValidationError
  );

  // Source resolve validation
  const resolveReq = parseSourceResolveRequest(
    Buffer.from(
      JSON.stringify({
        queryId: "sq_1234567890abcdef",
        candidateId: "sc_1234567890abcdef",
        attemptId: crypto.randomUUID(),
      }),
      "utf8"
    )
  );
  assert.equal(resolveReq.queryId, "sq_1234567890abcdef");
  assert.throws(
    () =>
      parseSourceResolveRequest(
        Buffer.from(
          JSON.stringify({
            queryId: "sq_1234567890abcdef",
            candidateId: "sc_1234567890abcdef",
            attemptId: "not-a-uuid",
          }),
          "utf8"
        )
      ),
    ContractValidationError
  );

  // Home feedback + impressions validation (rejecting invisible prefetches and URLs)
  const fb = parseHomeFeedbackRequest(
    Buffer.from(
      JSON.stringify({
        eventId: crypto.randomUUID(),
        itemId: "imdb:tt0133093",
        feedback: "love",
        snapshotId: "snap_01",
        rowId: "row_top_picks",
        position: 0,
      }),
      "utf8"
    )
  );
  assert.equal(fb.feedback, "love");
  assert.throws(
    () =>
      parseHomeFeedbackRequest(
        Buffer.from(
          JSON.stringify({
            eventId: crypto.randomUUID(),
            itemId: "https://leak.example/item",
            feedback: "like",
          }),
          "utf8"
        )
      ),
    ContractValidationError
  );

  assert.throws(
    () =>
      parseHomeImpressionsRequest(
        Buffer.from(
          JSON.stringify({
            impressions: [
              {
                eventId: crypto.randomUUID(),
                snapshotId: "snap_01",
                rowId: "row_1",
                position: 0,
                itemId: "imdb:tt0133093",
                interaction: "exposure",
                visible: false,
                viewedMs: 0,
              },
            ],
          }),
          "utf8"
        )
      ),
    ContractValidationError
  );
});

// ============================================================================
// 2. AM6B+ Source Ranker (lib/am6b-source-ranker.js)
// ============================================================================

test("am6b-source-ranker quarantines AV1, never infers FEL, prefers lossless over DD+ Atmos, and separates evidence tiers", () => {
  const candidates = [
    {
      candidateId: "sc_av1_4k",
      providerId: "prov_a",
      providerOrdinal: 0,
      streamIndex: 0,
      stream: {
        name: "ProviderA [RD+]",
        title: "Movie.2024.2160p.DV.HDR10.AV1.TrueHD.7.1.Atmos.REMUX.mkv 75 GB",
        url: "https://cdn.example/av1.mkv",
      },
    },
    {
      candidateId: "sc_ddp_atmos",
      providerId: "prov_a",
      providerOrdinal: 0,
      streamIndex: 1,
      stream: {
        name: "ProviderA [RD+]",
        title: "Movie.2024.2160p.DV.Profile.7.FEL.HEVC.DDP.5.1.Atmos.REMUX.mkv 62 GB",
        url: "https://cdn.example/ddp-atmos.mkv",
      },
    },
    {
      candidateId: "sc_truehd_no_atmos",
      providerId: "prov_a",
      providerOrdinal: 0,
      streamIndex: 2,
      stream: {
        name: "ProviderA [RD+]",
        title: "Movie.2024.2160p.DV.Profile.7.HEVC.TrueHD.7.1.REMUX.mkv 60 GB",
        url: "https://cdn.example/truehd.mkv",
      },
    },
    {
      candidateId: "sc_dtshdma",
      providerId: "prov_a",
      providerOrdinal: 0,
      streamIndex: 3,
      stream: {
        name: "ProviderA [RD+]",
        title: "Movie.2024.2160p.DV.HEVC.DTS-HD.MA.5.1.REMUX.mkv 58 GB",
        url: "https://cdn.example/dtshdma.mkv",
      },
    },
    {
      candidateId: "sc_pcm_multi",
      providerId: "prov_a",
      providerOrdinal: 0,
      streamIndex: 4,
      stream: {
        name: "ProviderA [RD+]",
        title: "Movie.2024.2160p.DV.HEVC.LPCM.5.1.REMUX.mkv 55 GB",
        url: "https://cdn.example/pcm.mkv",
      },
    },
    {
      candidateId: "sc_hdr10plus",
      providerId: "prov_b",
      providerOrdinal: 1,
      streamIndex: 0,
      stream: {
        name: "ProviderB [RD+]",
        title: "Movie.2024.2160p.HDR10+.HEVC.DTS-HD.MA.7.1.BluRay.mkv 40 GB",
        url: "https://cdn.example/hdr10plus.mkv",
      },
    },
  ];

  const ranked = rankSourcesForDevice(candidates, { deviceProfile: "am6b-plus-p3i" });

  // AV1 is hard-quarantined and never recommended or in primary
  assert.equal(ranked.primary.some((c) => c.candidateId === "sc_av1_4k"), false);
  const av1Alt = ranked.alternatives.find((c) => c.candidateId === "sc_av1_4k");
  assert.ok(av1Alt);
  assert.equal(av1Alt.compatibility, "quarantined");
  assert.equal(av1Alt.autoSelectable, false);
  assert.equal(av1Alt.quarantineReason, "unsupported_codec_av1");
  assert.ok(av1Alt.warnings.includes("av1_hardware_decode_unsupported_on_am6b_plus_p3i"));

  // Lossless TrueHD (no Atmos), DTS-HD MA, and multichannel LPCM ALL outrank lossy DD+ Atmos
  assert.equal(ranked.recommended.candidateId, "sc_truehd_no_atmos");
  const order = ranked.primary.map((c) => c.candidateId);
  assert.ok(order.indexOf("sc_truehd_no_atmos") < order.indexOf("sc_ddp_atmos"));
  assert.ok(order.indexOf("sc_dtshdma") < order.indexOf("sc_ddp_atmos"));
  assert.ok(order.indexOf("sc_pcm_multi") < order.indexOf("sc_ddp_atmos"));

  // Never infers FEL from DV / Profile 7 / FEL filename tags
  for (const item of ranked.ranked) {
    assert.equal(item.advertisedQuality.dolbyVision.enhancementLayer, "unknown");
    assert.equal(item.advertisedQuality.dolbyVision.felVerified, false);
    assert.equal(item.observedFormat.status, "unobserved");
    assert.equal(item.observedFormat.dvEnhancementLayer, "unknown");
    assert.equal(item.verifiedOutput.status, "unverified");
    assert.equal(item.verifiedOutput.dvMode, "unknown");
  }

  // HDR10+ on Sony XR-98X90L explicitly flags non-native HDR10+ fallback vs VS10
  const hdr10PlusDefault = ranked.ranked.find((c) => c.candidateId === "sc_hdr10plus");
  assert.equal(hdr10PlusDefault.hdrDelivery, "hdr10_base_layer_fallback");
  assert.ok(hdr10PlusDefault.warnings.includes("hdr10_plus_not_native_on_sony_x90l"));

  const rankedVs10 = rankSourcesForDevice(candidates, {
    deviceProfile: "am6b-plus-p3i",
    preferences: { allowHdr10PlusVs10: true },
  });
  const hdr10PlusVs10 = rankedVs10.ranked.find((c) => c.candidateId === "sc_hdr10plus");
  assert.equal(hdr10PlusVs10.hdrDelivery, "vs10_conversion");

  // Deterministic ordering regardless of input permutation
  const reversed = rankSourcesForDevice([...candidates].reverse(), {
    deviceProfile: "am6b-plus-p3i",
  });
  assert.deepEqual(
    reversed.ranked.map((c) => c.candidateId),
    ranked.ranked.map((c) => c.candidateId)
  );

  // Quality floor returns alternatives + downgradeWarning instead of silent downgrade
  const only720 = rankSourcesForDevice(
    [
      {
        candidateId: "sc_720p",
        providerId: "prov_a",
        stream: {
          name: "720p",
          title: "Movie.2024.720p.WEB-DL.H264.AAC.2.0.mkv",
          url: "https://cdn.example/720.mkv",
        },
      },
    ],
    {
      deviceProfile: "am6b-plus-p3i",
      preferences: { minResolutionHeight: 2160 },
    }
  );
  assert.equal(only720.recommended, null);
  assert.equal(only720.downgradeWarning, "no_source_meets_quality_floor");
  assert.equal(only720.alternatives.length, 1);

  // Direct check on inspectAdvertisedQuality for FEL tag string
  const felTagQuality = inspectAdvertisedQuality({
    title: "Movie.2160p.UHD.BluRay.REMUX.DV.P7.FEL.HEVC.TrueHD.7.1.Atmos.mkv",
  });
  assert.equal(felTagQuality.dolbyVision.advertised, true);
  assert.equal(felTagQuality.dolbyVision.profile, "p7");
  assert.equal(felTagQuality.dolbyVision.enhancementLayer, "unknown");
  assert.equal(felTagQuality.dolbyVision.felVerified, false);

  // DD+ without trailing word boundary (e.g. "DD+ Atmos" or "DD+.5.1") classifies as eac3
  const ddPlusSpace = inspectAdvertisedQuality({ title: "2160p HEVC DD+ Atmos" });
  assert.equal(ddPlusSpace.audioCodec, "eac3");
  assert.equal(ddPlusSpace.audioAtmos, true);
  const ddPlusDot = inspectAdvertisedQuality({ title: "Movie.2024.2160p.HEVC.DD+.5.1.mkv" });
  assert.equal(ddPlusDot.audioCodec, "eac3");
  assert.equal(ddPlusDot.audioChannels, "5.1");

  // Untagged stream label fallback NEVER reflects raw provider text / URLs / tokens
  const untaggedWithSecret = rankSourcesForDevice([
    {
      candidateId: "sc_untagged",
      providerId: "prov_secret",
      stream: {
        name: "https://secret-provider.example/watch?token=abc123",
        title: "Bearer private_token_99999999",
        url: "https://media.example/untagged.mkv",
      },
    },
  ]);
  const untaggedSummary = buildCandidateSummary(untaggedWithSecret.ranked[0]);
  assert.equal(untaggedSummary.displayLabel, "Stream");
  assert.equal(JSON.stringify(untaggedSummary).includes("secret-provider.example"), false);
  assert.equal(JSON.stringify(untaggedSummary).includes("private_token"), false);

  // Archive and Usenet/NZB transport fields are preserved for private resolve
  const archiveStream = {
    rarUrls: [["https://archive.example/part1.rar", 1024]],
    fileIdx: 0,
    fileMustInclude: [".mkv"],
  };
  const archiveTransport = extractSafeTransportPayload(
    archiveStream,
    fingerprintStream(archiveStream)
  );
  assert.deepEqual(archiveTransport.transport.rarUrls, archiveStream.rarUrls);
  assert.equal(archiveTransport.transport.fileIdx, 0);

  const nzbStream = {
    nzbUrl: "https://usenet.example/file.nzb?apikey=secret",
    servers: ["nntps://user:pass@news.example:563/4"],
    fileIdx: 1,
  };
  const nzbTransport = extractSafeTransportPayload(nzbStream, fingerprintStream(nzbStream));
  assert.equal(nzbTransport.transport.nzbUrl, nzbStream.nzbUrl);
  assert.deepEqual(nzbTransport.transport.servers, nzbStream.servers);
});

// ============================================================================
// 3. 6-Class Incomplete Outcome Classifier & SQLite Behavioral Store
// ============================================================================

test("classifyIncompleteOutcome covers all 6 classes and never decides from time alone", () => {
  const cases = [
    [
      "technical_playback_failure",
      { eventKind: "playback_error", errorCategory: "decode", watchedMs: 30_000, durationMs: 7_200_000 },
    ],
    [
      "source_replacement",
      { eventKind: "source_switch", switchedSource: true, replacedWithinMs: 15_000, watchedMs: 20_000, durationMs: 7_200_000 },
    ],
    [
      "accidental_selection",
      { eventKind: "playback_stop", stopReason: "user_back", userInitiatedStop: true, watchedMs: 12_000, durationMs: 7_200_000 },
    ],
    [
      "intentional_abandonment",
      { eventKind: "playback_stop", stopReason: "user_stop", userInitiatedStop: true, watchedMs: 900_000, positionMs: 900_000, durationMs: 7_200_000 },
    ],
    [
      "interrupted_viewing",
      { eventKind: "playback_stop", stopReason: "system_sleep", watchedMs: 1_200_000, durationMs: 7_200_000 },
    ],
    [
      "unknown_outcome",
      { eventKind: "playback_stop", watchedMs: 10_000, durationMs: 7_200_000 },
    ],
  ];

  const seen = new Set();
  for (const [expected, input] of cases) {
    const actual = classifyIncompleteOutcome(input);
    assert.equal(actual, expected);
    seen.add(actual);
  }
  assert.deepEqual([...seen].sort(), [...INCOMPLETE_OUTCOME_CLASSES].sort());

  // Time alone NEVER classifies as accidental_selection or intentional_abandonment
  assert.equal(
    classifyIncompleteOutcome({ eventKind: "playback_stop", watchedMs: 5_000, durationMs: 7_200_000 }),
    "unknown_outcome"
  );
  assert.equal(
    classifyIncompleteOutcome({ eventKind: "playback_stop", watchedMs: 1_500_000, durationMs: 7_200_000 }),
    "unknown_outcome"
  );
});

sqliteTest(
  "SQLite 0011 behavioral store: append-only multi-play, retry dedupe, 409 conflict, atomic completion, and atomic purge on clear/delete",
  async (t) => {
    const { repositories, database, now } = createSqliteFixture(t, 77);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
    assert.equal(database.pragma("integrity_check", { simple: true }), "ok");

    const created = await repositories.profiles.create({ displayName: "Cinema" });
    const profile = created.profile;
    const registered = await repositories.devices.register(profile.id, { displayName: "AM6B+" });
    const device = registered.device;
    const contentKey = "a".repeat(64);
    const canonicalIdentity = {
      provider: "imdb",
      id: "tt0133093",
      mediaType: "movie",
      provenance: "metadata-request",
      confidence: "canonical",
    };

    // Play 1: completion derived ONCE from accepted completion history with ZERO telemetry
    const attempt1 = crypto.randomUUID();
    const digest1 = hashOpaqueValue("claim-1");
    const grant1 = await repositories.historyGrants.reserve({
      attemptId: attempt1,
      requestDigest: digest1,
      profileId: profile.id,
      profileRevision: profile.revision,
      deviceId: device.id,
      deviceGeneration: device.generation,
      historyGeneration: 1,
      playbackGeneration: "g1:0",
    });
    await repositories.historyGrants.finalize({
      grantId: grant1.grantId,
      requestDigest: digest1,
      authority: {
        profileId: profile.id,
        profileRevision: profile.revision,
        deviceId: device.id,
        deviceGeneration: device.generation,
        historyGeneration: 1,
        playbackGeneration: "g1:0",
        providerRevision: "1",
        contextId: "ctx_play1_0001",
        contextRevision: "1",
        sessionId: grant1.sessionId,
        contentKey,
        canonicalIdentity,
        displaySnapshot: { title: "The Matrix", year: 1999 },
        claimStatus: "claimed",
        traktEligible: true,
        supersededSessionId: null,
      },
    });
    const completionIdem = crypto.randomUUID();
    const completionDigest = hashOpaqueValue("completion-1");
    const completionInput = {
      profileId: profile.id,
      deviceId: device.id,
      grantToken: grant1.grantToken,
      idempotencyKey: completionIdem,
      requestDigest: completionDigest,
      event: {
        event: "completion",
        sessionRevision: 1,
        positionMs: 7_200_000,
        durationMs: 7_200_000,
        watchedMs: 7_000_000,
        playbackPreferences: {},
      },
    };
    await repositories.historyGrants.applyEvent(completionInput);
    // Exact retry of terminal completion MUST NOT duplicate completion behavioral row
    await repositories.historyGrants.applyEvent(completionInput);

    // Play 2 (rewatch of SAME title): telemetry + completion -> distinct append-only rows preserved!
    now.value += 5_000;
    const attempt2 = crypto.randomUUID();
    const digest2 = hashOpaqueValue("claim-2");
    const grant2 = await repositories.historyGrants.reserve({
      attemptId: attempt2,
      requestDigest: digest2,
      profileId: profile.id,
      profileRevision: profile.revision,
      deviceId: device.id,
      deviceGeneration: device.generation,
      historyGeneration: 1,
      playbackGeneration: "g1:0",
    });
    await repositories.historyGrants.finalize({
      grantId: grant2.grantId,
      requestDigest: digest2,
      authority: {
        profileId: profile.id,
        profileRevision: profile.revision,
        deviceId: device.id,
        deviceGeneration: device.generation,
        historyGeneration: 1,
        playbackGeneration: "g1:0",
        providerRevision: "1",
        contextId: "ctx_play2_0002",
        contextRevision: "2",
        sessionId: grant2.sessionId,
        contentKey,
        canonicalIdentity,
        displaySnapshot: { title: "The Matrix", year: 1999 },
        claimStatus: "claimed",
        traktEligible: true,
        supersededSessionId: null,
      },
    });

    const telemetryEventId = crypto.randomUUID();
    const telemetryDigestA = hashOpaqueValue("tel-a");
    const recordedTel = await repositories.behavioralEvents.recordTelemetry({
      profileId: profile.id,
      deviceId: device.id,
      deviceGeneration: device.generation,
      historyGeneration: 1,
      eventId: telemetryEventId,
      attemptId: attempt2,
      sessionId: grant2.sessionId,
      sessionRevision: 1,
      eventKind: "playback_stop",
      contentKey,
      canonicalIdentity,
      watchedMs: 900_000,
      durationMs: 7_200_000,
      requestDigest: telemetryDigestA,
      payload: { userInitiatedStop: true, stopReason: "user_stop", positionMs: 900_000 },
    });
    assert.equal(recordedTel.status, "recorded");
    assert.equal(recordedTel.event.completed, false);
    assert.equal(recordedTel.event.outcomeClass, "intentional_abandonment");

    // Identical retry deduplicates
    const dupTel = await repositories.behavioralEvents.recordTelemetry({
      profileId: profile.id,
      deviceId: device.id,
      deviceGeneration: device.generation,
      historyGeneration: 1,
      eventId: telemetryEventId,
      attemptId: attempt2,
      sessionId: grant2.sessionId,
      sessionRevision: 1,
      eventKind: "playback_stop",
      contentKey,
      canonicalIdentity,
      watchedMs: 900_000,
      durationMs: 7_200_000,
      requestDigest: telemetryDigestA,
      payload: { userInitiatedStop: true, stopReason: "user_stop", positionMs: 900_000 },
    });
    assert.equal(dupTel.status, "duplicate");

    // Conflicting reuse of same eventId throws 409
    await assert.rejects(
      () =>
        repositories.behavioralEvents.recordTelemetry({
          profileId: profile.id,
          deviceId: device.id,
          deviceGeneration: device.generation,
          historyGeneration: 1,
          eventId: telemetryEventId,
          attemptId: attempt2,
          sessionId: grant2.sessionId,
          sessionRevision: 1,
          eventKind: "playback_error",
          contentKey,
          canonicalIdentity,
          watchedMs: 1000,
          durationMs: 7_200_000,
          requestDigest: hashOpaqueValue("tel-conflict"),
          payload: { errorCategory: "decode" },
        }),
      (error) => error.code === "behavioral_event_conflict" && error.status === 409
    );

    // SQLite CHECK constraint forbids device_telemetry with completed=1 at DDL level
    assert.throws(() => {
      database
        .prepare(
          `INSERT INTO rec_behavioral_events (
            profile_id, event_id, event_kind, source_origin, history_generation,
            completed, outcome_class, watched_ms, duration_ms, request_digest, payload_json, created_at
          ) VALUES (?, ?, 'playback_stop', 'device_telemetry', 1, 1, 'completed', 0, 0, ?, '{}', ?)`
        )
        .run(profile.id, crypto.randomUUID(), hashOpaqueValue("bad"), now.value);
    });

    // Two distinct plays of the same title exist as separate append-only rows!
    const eventsBeforeClear = await repositories.behavioralEvents.listBehavioralEvents(profile.id, {
      contentKey,
    });
    assert.equal(eventsBeforeClear.length, 2);
    assert.equal(eventsBeforeClear.filter((e) => e.completed === true).length, 1);
    assert.equal(eventsBeforeClear.filter((e) => e.completed === false).length, 1);

    // Record feedback + impressions + native_source_selection
    await repositories.behavioralEvents.recordFeedback({
      profileId: profile.id,
      deviceId: device.id,
      deviceGeneration: device.generation,
      historyGeneration: 1,
      eventId: crypto.randomUUID(),
      itemId: "imdb:tt0133093",
      feedback: "love",
      requestDigest: hashOpaqueValue("fb-1"),
    });
    await repositories.behavioralEvents.recordImpressions({
      profileId: profile.id,
      deviceId: device.id,
      deviceGeneration: device.generation,
      historyGeneration: 1,
      impressions: [
        {
          eventId: crypto.randomUUID(),
          snapshotId: "snap_1",
          rowId: "row_1",
          position: 0,
          itemId: "imdb:tt0133093",
          interaction: "exposure",
          viewedMs: 1200,
          requestDigest: hashOpaqueValue("imp-1"),
        },
      ],
    });
    await repositories.behavioralEvents.saveSourceSelection({
      profileId: profile.id,
      deviceId: device.id,
      profileRevision: profile.revision,
      deviceGeneration: device.generation,
      providerRevision: "1",
      playbackGeneration: "g1:0",
      queryId: "sq_1234567890",
      candidateId: "sc_1234567890",
      providerId: "prov_1",
      contentKey,
      transportPayload: { transport: { url: "https://media.example/a.mkv" }, fingerprints: ["v1:url:sha256:" + "b".repeat(64)] },
    });

    // Atomic purge on clearHistory removes ALL behavioral, feedback, impressions, and selections!
    const cleared = await repositories.historyGrants.clearHistory(profile.id);
    assert.equal(cleared.historyGeneration, 2);
    assert.equal(
      database.prepare("SELECT count(*) AS c FROM rec_behavioral_events WHERE profile_id = ?").get(profile.id).c,
      0
    );
    assert.equal(
      database.prepare("SELECT count(*) AS c FROM rec_feedback_events WHERE profile_id = ?").get(profile.id).c,
      0
    );
    assert.equal(
      database.prepare("SELECT count(*) AS c FROM rec_impressions WHERE profile_id = ?").get(profile.id).c,
      0
    );
    assert.equal(
      database.prepare("SELECT count(*) AS c FROM native_source_selections WHERE profile_id = ?").get(profile.id).c,
      0
    );

    // Stale historyGeneration telemetry rejected after clear
    await assert.rejects(
      () =>
        repositories.behavioralEvents.recordTelemetry({
          profileId: profile.id,
          deviceId: device.id,
          deviceGeneration: device.generation,
          historyGeneration: 1,
          eventId: crypto.randomUUID(),
          attemptId: attempt2,
          sessionId: grant2.sessionId,
          sessionRevision: 1,
          eventKind: "playback_stop",
          watchedMs: 1000,
          durationMs: 7_200_000,
          requestDigest: hashOpaqueValue("stale-tel"),
          payload: {},
        }),
      (error) => error.code === "history_generation_changed" && error.status === 409
    );

    // Re-add rows at generation 2, then verify atomic purge on profile deletion (erase)
    await repositories.behavioralEvents.recordFeedback({
      profileId: profile.id,
      deviceId: device.id,
      deviceGeneration: device.generation,
      historyGeneration: 2,
      eventId: crypto.randomUUID(),
      itemId: "imdb:tt0133093",
      feedback: "like",
      requestDigest: hashOpaqueValue("fb-2"),
    });
    const pending = await repositories.profiles.beginErasure(profile.id, profile.revision);
    assert.equal(pending.deletionState, "pending");
    const erased = await repositories.profiles.erase(profile.id);
    assert.equal(erased, true);
    assert.equal(
      database.prepare("SELECT count(*) AS c FROM rec_feedback_events WHERE profile_id = ?").get(profile.id).c,
      0
    );
  }
);

// ============================================================================
// 4. ProviderGatewayService.queryProgressive unit tests
// ============================================================================

test("ProviderGatewayService.queryProgressive streams fast provider immediately and consumer abort does not cancel shared fetch", async () => {
  const PROFILE = "profile_prog_0001";
  const fastStream = {
    name: "Fast [RD+]",
    title: "Movie.2024.2160p.DV.HEVC.TrueHD.7.1.REMUX.mkv",
    url: "https://fast.example/movie.mkv?token=secret",
  };
  const slowStream = {
    name: "Slow [RD+]",
    title: "Movie.2024.1080p.BluRay.DTS-HD.MA.5.1.mkv",
    url: "https://slow.example/movie.mkv?token=secret",
  };

  const slowGate = deferred();
  let slowAborted = false;
  let slowFetchCount = 0;

  const providersRepo = {
    async list() {
      return {
        revision: 1,
        providers: [
          {
            providerId: "prov_fast",
            ordinal: 0,
            descriptor: {
              transportUrl: "https://fast-addon.example/manifest.json",
              manifest: {
                id: "org.example.fast",
                version: "1.0.0",
                name: "Fast",
                types: ["movie"],
                idPrefixes: ["tt"],
                resources: ["stream"],
              },
            },
          },
          {
            providerId: "prov_slow",
            ordinal: 1,
            descriptor: {
              transportUrl: "https://slow-addon.example/manifest.json",
              manifest: {
                id: "org.example.slow",
                version: "1.0.0",
                name: "Slow",
                types: ["movie"],
                idPrefixes: ["tt"],
                resources: ["stream"],
              },
            },
          },
        ],
      };
    },
  };

  const contextStore = new SourceContextStore();
  const coordinator = new ProviderCollectionCoordinator({
    providers: providersRepo,
    playbackContexts: contextStore,
  });
  const gateway = new ProviderGatewayService({
    providerCollectionCoordinator: coordinator,
    playbackContexts: contextStore,
    fetchPolicy: {
      async fetchJson(url, options = {}) {
        if (url.includes("fast-addon.example")) {
          return { value: { streams: [fastStream] } };
        }
        slowFetchCount += 1;
        if (options.signal) {
          options.signal.addEventListener("abort", () => {
            slowAborted = true;
          });
        }
        return slowGate.promise;
      },
    },
  });

  // Consumer 1 starts and receives fast provider BEFORE slow settles, then aborts!
  const consumer1Abort = new AbortController();
  const consumer1Batches = [];
  const consumer1GotFast = deferred();

  const consumer1Promise = gateway.queryProgressive(
    PROFILE,
    { resource: "stream", type: "movie", id: "tt0133093" },
    {
      signal: consumer1Abort.signal,
      firstAcceptableMs: 100,
      maxWaitMs: 5_000,
      onProviderBatch(batch) {
        consumer1Batches.push(batch);
        if (batch.providerId === "prov_fast") consumer1GotFast.resolve(batch);
      },
    }
  );

  // Consumer 2 joins concurrently and waits for both providers
  const consumer2Batches = [];
  const consumer2Promise = gateway.queryProgressive(
    PROFILE,
    { resource: "stream", type: "movie", id: "tt0133093" },
    {
      firstAcceptableMs: 100,
      maxWaitMs: 5_000,
      onProviderBatch(batch) {
        consumer2Batches.push(batch);
      },
    }
  );

  const fastBatch = await consumer1GotFast.promise;
  assert.equal(fastBatch.providerId, "prov_fast");
  assert.equal(fastBatch.items.length, 1);
  // Context MUST already be recorded before batch was emitted!
  const claimAttempt = crypto.randomUUID();
  const claimCheck = await contextStore.claim(
    PROFILE,
    "device_prog_0001",
    {
      attemptId: claimAttempt,
      fingerprints: fingerprintStream(fastStream),
      intentUrlHash: hashOpaqueValue(fastStream.url),
      launchedAt: new Date().toISOString(),
    },
    {
      sessionId: "sess_prog_000001",
      requestDigest: hashOpaqueValue(claimAttempt),
    }
  );
  assert.equal(claimCheck.status, "claimed");

  // Abort Consumer 1 while slow provider is still pending
  consumer1Abort.abort();
  await assert.rejects(() => consumer1Promise, (err) => err.code === "gateway_aborted");
  assert.equal(slowAborted, false, "consumer abort must not cancel shared provider fetch");

  // Resolve slow provider -> Consumer 2 receives BOTH fast and slow via shared fetch (only 1 slow fetch!)
  slowGate.resolve({ value: { streams: [slowStream] } });
  const consumer2Result = await consumer2Promise;
  assert.equal(slowFetchCount, 1);
  assert.equal(consumer2Result.totalProviders, 2);
  assert.equal(consumer2Result.settledProviders, 2);
  assert.equal(consumer2Result.pendingProviders, 0);
  assert.equal(consumer2Result.timedOut, false);
  assert.equal(consumer2Batches.length, 2);
  assert.deepEqual(
    consumer2Batches.map((b) => b.providerId),
    ["prov_fast", "prov_slow"]
  );
});

test("ProviderGatewayService.queryProgressive finishes immediately for single-aggregator AIOStreams without artificial wait", async () => {
  const PROFILE = "profile_aio_0001";
  const aioStream = {
    name: "AIOStreams [RD+]",
    title: "Movie.2024.2160p.DV.HEVC.TrueHD.7.1.Atmos.REMUX.mkv",
    url: "https://aio.example/stream.mkv",
  };
  const providersRepo = {
    async list() {
      return {
        revision: 1,
        providers: [
          {
            providerId: "prov_aiostreams",
            ordinal: 0,
            descriptor: {
              transportUrl: "https://aiostreams.example/manifest.json",
              manifest: {
                id: "org.example.aiostreams",
                version: "1.0.0",
                name: "AIOStreams",
                types: ["movie"],
                idPrefixes: ["tt"],
                resources: ["stream"],
              },
            },
          },
        ],
      };
    },
  };
  const contextStore = new SourceContextStore();
  const coordinator = new ProviderCollectionCoordinator({
    providers: providersRepo,
    playbackContexts: contextStore,
  });
  const gateway = new ProviderGatewayService({
    providerCollectionCoordinator: coordinator,
    playbackContexts: contextStore,
    fetchPolicy: {
      async fetchJson() {
        return { value: { streams: [aioStream] } };
      },
    },
  });

  const startedAt = Date.now();
  const result = await gateway.queryProgressive(
    PROFILE,
    { resource: "stream", type: "movie", id: "tt0133093" },
    { firstAcceptableMs: 4000, maxWaitMs: 10000 }
  );
  const wallMs = Date.now() - startedAt;
  assert.equal(result.totalProviders, 1);
  assert.equal(result.settledProviders, 1);
  assert.equal(result.pendingProviders, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.items.length, 1);
  assert.ok(wallMs < 1500, "single-aggregator must complete immediately without waiting for deadlines");
});

// ============================================================================
// 5. Full HTTP End-to-End Integration Tests (index.js)
// ============================================================================

process.env.NODE_ENV = "test";
process.env.CONFIG_SECRET = "jumpgate-appliance-http-test-secret";
process.env.TRAKT_CLIENT_SECRET = "jumpgate-appliance-http-trakt-secret";
process.env.PUBLIC_BASE_URL = "https://jumpgate.test";
process.env.JUMPGATE_TEST_ALLOW_LOOPBACK = "1";
process.env.JUMPGATE_TEST_GLOBAL_RATE_LIMIT = "10000";

const app = require("../index");

let server;
let baseUrl;
let slowProviderGate = null;

const FAST_TRUEHD_STREAM = {
  name: "FastProvider [RD+]",
  title: "The.Matrix.1999.2160p.DV.Profile.7.FEL.HEVC.TrueHD.7.1.REMUX.mkv 64 GB",
  url: "https://media.example/matrix-truehd.mkv?token=super-secret-token-123",
  behaviorHints: {
    filename: "The.Matrix.1999.2160p.DV.Profile.7.FEL.HEVC.TrueHD.7.1.REMUX.mkv",
    videoSize: 64 * 1024 * 1024 * 1024,
    proxyHeaders: {
      request: {
        Authorization: "Bearer super-secret-upstream-header",
      },
    },
  },
};

const FAST_AV1_STREAM = {
  name: "FastProvider [RD+]",
  title: "The.Matrix.1999.2160p.DV.AV1.TrueHD.7.1.Atmos.REMUX.mkv 70 GB",
  url: "https://media.example/matrix-av1.mkv?token=av1-secret",
};

const FAST_DDP_ATMOS_STREAM = {
  name: "FastProvider [RD+]",
  title: "The.Matrix.1999.2160p.DV.HEVC.DDP.5.1.Atmos.REMUX.mkv 50 GB",
  url: "https://media.example/matrix-ddp.mkv?token=ddp-secret",
};

const SLOW_BACKUP_STREAM = {
  name: "SlowProvider [RD+]",
  title: "The.Matrix.1999.1080p.BluRay.HEVC.DTS-HD.MA.5.1.mkv 25 GB",
  url: "https://slow.example/matrix-1080p.mkv?token=slow-secret",
};

async function listenLoopback(httpServer) {
  await new Promise((resolve, reject) => {
    httpServer.listen(0, "127.0.0.1", resolve);
    httpServer.once("error", reject);
  });
  return `http://127.0.0.1:${httpServer.address().port}`;
}

async function httpRequest(pathname, options = {}) {
  const response = await fetch(baseUrl + pathname, options);
  const contentType = response.headers.get("content-type") || "";
  const text = await response.text();
  const body = contentType.includes("application/json") && text ? JSON.parse(text) : text;
  return { response, body, text };
}

async function postJson(pathname, body, headers = {}) {
  return httpRequest(pathname, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function createConfigBlob(name) {
  const { response, body } = await postJson("/test-encrypt", {
    v: 2,
    profileId: Buffer.from(`appliance:${name}`).toString("base64url"),
    name,
    tmdbKey: "",
    trakt: {},
    upstream: "",
    settings: { subtitle_languages: "en", subtitles_enabled: true },
  });
  assert.equal(response.status, 200);
  return body.blob;
}

async function pairDeviceForConfig(configBlob) {
  const issued = await postJson("/pair/device/code", {});
  const activated = await postJson("/pair/activate", {
    userCode: issued.body.userCode,
    config: configBlob,
    activationRetryToken: crypto.randomBytes(32).toString("base64url"),
  });
  assert.equal(activated.response.status, 200, JSON.stringify(activated.body));
  const managementCookie = (activated.response.headers.get("set-cookie") || "").split(";")[0];
  const paired = await postJson("/pair/device/token", { deviceCode: issued.body.deviceCode });
  assert.equal(paired.response.status, 200);
  return {
    ...paired.body,
    managementCookie,
    managementCsrf: activated.body.managementCsrf,
  };
}

function providerDescriptor(id, name, transportUrl) {
  return {
    transportUrl,
    manifest: {
      id,
      version: "1.0.0",
      name,
      types: ["movie", "series"],
      idPrefixes: ["tt"],
      resources: ["stream"],
    },
  };
}

async function setProfileProviders(device, descriptors, expectedRevision = 0) {
  const res = await httpRequest("/api/profile/providers", {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      cookie: device.managementCookie,
      "x-jumpgate-csrf": device.managementCsrf,
    },
    body: JSON.stringify({ expectedRevision, descriptors }),
  });
  assert.equal(res.response.status, 200, JSON.stringify(res.body));
  return res.body;
}

before(async () => {
  app.setProviderGatewayFetchPolicyForTest({
    async fetchJson(url) {
      if (url.includes("fast-provider.example")) {
        return {
          value: {
            streams: [FAST_AV1_STREAM, FAST_DDP_ATMOS_STREAM, FAST_TRUEHD_STREAM],
          },
        };
      }
      if (url.includes("aio-single.example")) {
        return {
          value: {
            streams: [FAST_TRUEHD_STREAM],
          },
        };
      }
      if (url.includes("slow-provider.example")) {
        if (slowProviderGate) return slowProviderGate.promise;
        return { value: { streams: [SLOW_BACKUP_STREAM] } };
      }
      return { value: { streams: [] } };
    },
  });
  await app.storageReady();
  server = http.createServer(app);
  baseUrl = await listenLoopback(server);
});

after(async () => {
  if (slowProviderGate) {
    slowProviderGate.resolve({ value: { streams: [] } });
    slowProviderGate = null;
  }
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await app.closeStorage();
});

test("HTTP E2E: progressive query-stream (fast + slow), zero secret leakage, private resolve -> unchanged claim parity, multi-Ugoos history delta sync, telemetry, feedback, impressions, and history clear", async () => {
  const configA = await createConfigBlob("ugoos-profile-a");
  const configB = await createConfigBlob("ugoos-profile-b");
  const ugoosLivingRoom = await pairDeviceForConfig(configA);
  const ugoosAbroad = await pairDeviceForConfig(configA);
  const otherProfileDevice = await pairDeviceForConfig(configB);

  const authLiving = { authorization: `Bearer ${ugoosLivingRoom.deviceToken}` };
  const authAbroad = { authorization: `Bearer ${ugoosAbroad.deviceToken}` };
  const authOther = { authorization: `Bearer ${otherProfileDevice.deviceToken}` };

  // Install fast healthy provider + stalled slow provider on Profile A
  await setProfileProviders(
    ugoosLivingRoom,
    [
      providerDescriptor("org.fast", "FastProvider", "https://fast-provider.example/manifest.json"),
      providerDescriptor("org.slow", "SlowProvider", "https://slow-provider.example/manifest.json"),
    ],
    0
  );

  // 1. Progressive POST /v1/sources/query-stream streams fast healthy provider while slow provider stalls
  slowProviderGate = deferred();
  const streamRes = await postJson(
    "/v1/sources/query-stream",
    {
      type: "movie",
      id: "tt0133093",
      deviceProfile: "am6b-plus-p3i",
      firstAcceptableMs: 100,
      maxWaitMs: 300,
      display: { title: "The Matrix", year: 1999 },
    },
    authLiving
  );
  assert.equal(streamRes.response.status, 200, streamRes.text);
  assert.match(streamRes.response.headers.get("content-type") || "", /application\/x-ndjson/);
  assert.equal(streamRes.response.headers.get("cache-control"), "no-store");

  // ZERO playable URLs, headers, cookies, or secrets may appear anywhere in query-stream response!
  assert.equal(streamRes.text.includes("media.example"), false);
  assert.equal(streamRes.text.includes("super-secret-token"), false);
  assert.equal(streamRes.text.includes("super-secret-upstream-header"), false);
  assert.equal(streamRes.text.includes("proxyHeaders"), false);

  const frames = streamRes.text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const batchFrames = frames.filter((f) => f.type === "provider_batch");
  const completeFrame = frames.find((f) => f.type === "complete");
  assert.equal(batchFrames.length, 1);
  assert.ok(completeFrame);
  assert.equal(completeFrame.timedOut, true);
  assert.equal(completeFrame.settledProviders, 1);
  assert.equal(completeFrame.pendingProviders, 1);
  assert.equal(completeFrame.totalProviders, 2);

  // Verify AM6B+ ranking in NDJSON frames: TrueHD beats DD+ Atmos, AV1 is quarantined, FEL never inferred
  const candidates = batchFrames[0].candidates;
  assert.equal(candidates.length, 3);
  const recommended = candidates.find((c) => c.candidateId === completeFrame.recommendedCandidateId);
  assert.ok(recommended);
  assert.equal(recommended.advertisedQuality.audioCodec, "truehd");
  assert.equal(recommended.advertisedQuality.dolbyVision.enhancementLayer, "unknown");
  assert.equal(recommended.advertisedQuality.dolbyVision.felVerified, false);
  assert.equal(recommended.observedFormat.status, "unobserved");
  assert.equal(recommended.verifiedOutput.status, "unverified");

  const av1Candidate = candidates.find((c) => c.advertisedQuality.videoCodec === "av1");
  assert.ok(av1Candidate);
  assert.equal(av1Candidate.quarantined, true);
  assert.equal(av1Candidate.autoSelectable, false);
  assert.ok(completeFrame.alternativeCandidateIds.includes(av1Candidate.candidateId));

  // Release slow gate cleanly so no dangling promise remains
  slowProviderGate.resolve({ value: { streams: [SLOW_BACKUP_STREAM] } });
  slowProviderGate = null;

  // 2. Private POST /v1/sources/resolve with fresh UUID attemptId
  const attemptId = crypto.randomUUID();
  const resolved = await postJson(
    "/v1/sources/resolve",
    {
      queryId: completeFrame.queryId,
      candidateId: recommended.candidateId,
      attemptId,
    },
    authLiving
  );
  assert.equal(resolved.response.status, 200, JSON.stringify(resolved.body));
  assert.equal(resolved.response.headers.get("cache-control"), "private, no-store");
  assert.equal(resolved.body.transport.url, FAST_TRUEHD_STREAM.url);
  assert.equal(
    resolved.body.transport.proxyHeaders.request.Authorization,
    "Bearer super-secret-upstream-header"
  );
  assert.deepEqual(resolved.body.fingerprints, fingerprintStream(FAST_TRUEHD_STREAM));

  // Cross-device resolve on same profile MUST be rejected (404)
  const crossDeviceResolve = await postJson(
    "/v1/sources/resolve",
    {
      queryId: completeFrame.queryId,
      candidateId: recommended.candidateId,
      attemptId: crypto.randomUUID(),
    },
    authAbroad
  );
  assert.equal(crossDeviceResolve.response.status, 404);

  // Reusing the same attemptId on a DIFFERENT candidate MUST fail with 409
  const ddpCandidate = candidates.find((c) => c.advertisedQuality.audioCodec === "eac3");
  const reuseAttemptConflict = await postJson(
    "/v1/sources/resolve",
    {
      queryId: completeFrame.queryId,
      candidateId: ddpCandidate.candidateId,
      attemptId,
    },
    authLiving
  );
  assert.equal(reuseAttemptConflict.response.status, 409);
  assert.equal(reuseAttemptConflict.body.error, "source_resolve_attempt_conflict");

  // Re-resolving already-resolved candidate with DIFFERENT attemptId MUST fail with 409
  const differentAttemptConflict = await postJson(
    "/v1/sources/resolve",
    {
      queryId: completeFrame.queryId,
      candidateId: recommended.candidateId,
      attemptId: crypto.randomUUID(),
    },
    authLiving
  );
  assert.equal(differentAttemptConflict.response.status, 409);
  assert.equal(differentAttemptConflict.body.error, "source_selection_already_resolved");

  // 3. Unchanged POST /v1/playback/claim using resolved attemptId & fingerprints achieves exact fingerprint parity
  const claimRes = await postJson(
    "/v1/playback/claim",
    {
      attemptId,
      fingerprints: resolved.body.fingerprints,
      intentUrlHash: hashOpaqueValue(resolved.body.transport.url),
      launchedAt: new Date().toISOString(),
    },
    authLiving
  );
  assert.equal(claimRes.response.status, 200, JSON.stringify(claimRes.body));
  assert.equal(claimRes.body.status, "claimed");
  assert.equal(claimRes.body.context.contentKey, resolved.body.contentKey);
  // Public claim projection MUST NOT leak transport URL or proxy headers!
  const claimText = JSON.stringify(claimRes.body);
  assert.equal(claimText.includes("media.example"), false);
  assert.equal(claimText.includes("super-secret-upstream-header"), false);

  // 4. POST /v1/playback/telemetry v1 validates active session, records append-only, rejects conflicts/secrets/completed
  const telEventId = crypto.randomUUID();
  const telBody = {
    schemaVersion: 1,
    eventId: telEventId,
    attemptId,
    sessionId: claimRes.body.sessionId,
    sessionRevision: claimRes.body.sessionRevision,
    eventKind: "playback_rebuffer",
    watchedMs: 45_000,
    durationMs: 8_160_000,
    positionMs: 45_000,
    rebufferCount: 1,
    rebufferMs: 1200,
    observedFormat: {
      videoCodec: "hevc",
      hdrFormat: "dv",
      dvProfile: "p7",
      dvEnhancementLayer: "unknown",
      audioCodec: "truehd",
      audioChannels: "7.1",
      evidenceSource: "kodi_player_probe",
    },
  };
  const telOk = await postJson("/v1/playback/telemetry", telBody, authLiving);
  assert.equal(telOk.response.status, 200, JSON.stringify(telOk.body));
  assert.equal(telOk.response.headers.get("cache-control"), "no-store");
  assert.equal(telOk.body.status, "recorded");
  assert.equal(telOk.body.completed, false);

  // Retry deduplication
  const telDup = await postJson("/v1/playback/telemetry", telBody, authLiving);
  assert.equal(telDup.response.status, 200);
  assert.equal(telDup.body.status, "duplicate");

  // Conflicting eventId reuse -> 409
  const telConflict = await postJson(
    "/v1/playback/telemetry",
    { ...telBody, watchedMs: 99_000 },
    authLiving
  );
  assert.equal(telConflict.response.status, 409);
  assert.equal(telConflict.body.error, "behavioral_event_conflict");

  // Wrong sessionRevision -> 409 telemetry_session_stale
  const telStaleRev = await postJson(
    "/v1/playback/telemetry",
    { ...telBody, eventId: crypto.randomUUID(), sessionRevision: claimRes.body.sessionRevision + 1 },
    authLiving
  );
  assert.equal(telStaleRev.response.status, 409);
  assert.equal(telStaleRev.body.error, "telemetry_session_stale");

  // Cross-device telemetry -> 404 playback_session_not_found
  const telCrossDevice = await postJson(
    "/v1/playback/telemetry",
    { ...telBody, eventId: crypto.randomUUID() },
    authAbroad
  );
  assert.equal(telCrossDevice.response.status, 404);

  // 5. Unchanged POST /v1/history/events progress -> Device 2 syncs via GET /v1/history/changes
  const progressRes = await postJson(
    "/v1/history/events",
    {
      event: "progress",
      sessionRevision: claimRes.body.sessionRevision,
      positionMs: 1_800_000,
      durationMs: 8_160_000,
      watchedMs: 1_800_000,
    },
    {
      ...authLiving,
      "x-jumpgate-history-grant": claimRes.body.historyGrant,
      "idempotency-key": crypto.randomUUID(),
    }
  );
  assert.equal(progressRes.response.status, 200, JSON.stringify(progressRes.body));

  // Second Ugoos box (in another country, same profile) pulls delta changes since cursor 0
  const delta1 = await httpRequest("/v1/history/changes?since=0&limit=50", { headers: authAbroad });
  assert.equal(delta1.response.status, 200, JSON.stringify(delta1.body));
  assert.equal(delta1.response.headers.get("cache-control"), "no-store");
  assert.equal(delta1.body.ok, true);
  assert.equal(delta1.body.changes.length, 1);
  assert.equal(delta1.body.changes[0].contentKey, resolved.body.contentKey);
  assert.equal(delta1.body.changes[0].deleted, false);
  assert.equal(delta1.body.changes[0].entry.positionMs, 1_800_000);
  assert.equal(delta1.body.changes[0].entry.completed, false);
  assert.ok(delta1.body.nextCursor > 0);

  // Profile B sees ZERO changes (strict profile isolation)
  const otherDelta = await httpRequest("/v1/history/changes?since=0", { headers: authOther });
  assert.equal(otherDelta.response.status, 200);
  assert.equal(otherDelta.body.changes.length, 0);

  // Device 1 posts completion -> Device 2 polls incrementally with ?since=<nextCursor>
  const completeHistoryRes = await postJson(
    "/v1/history/events",
    {
      event: "completion",
      sessionRevision: progressRes.body.sessionRevision,
      positionMs: 8_160_000,
      durationMs: 8_160_000,
      watchedMs: 8_000_000,
    },
    {
      ...authLiving,
      "x-jumpgate-history-grant": claimRes.body.historyGrant,
      "idempotency-key": crypto.randomUUID(),
    }
  );
  assert.equal(completeHistoryRes.response.status, 200, JSON.stringify(completeHistoryRes.body));

  const delta2 = await httpRequest(
    `/v1/history/changes?since=${delta1.body.nextCursor}&limit=50`,
    { headers: authAbroad }
  );
  assert.equal(delta2.response.status, 200);
  assert.equal(delta2.body.changes.length, 1);
  assert.equal(delta2.body.changes[0].entry.completed, true);
  assert.ok(delta2.body.nextCursor > delta1.body.nextCursor);

  // Polling again with updated cursor returns empty incremental delta
  const delta3 = await httpRequest(
    `/v1/history/changes?since=${delta2.body.nextCursor}`,
    { headers: authAbroad }
  );
  assert.equal(delta3.response.status, 200);
  assert.equal(delta3.body.changes.length, 0);
  assert.equal(delta3.body.nextCursor, delta2.body.nextCursor);

  // 6. Home feedback & impressions HTTP contracts + idempotency + 409 conflict
  const fbEventId = crypto.randomUUID();
  const fbPayload = {
    eventId: fbEventId,
    itemId: "imdb:tt0133093",
    feedback: "love",
    snapshotId: "snap_home_1",
    rowId: "row_continue",
    position: 0,
  };
  const fb1 = await postJson("/v1/home/feedback", fbPayload, authLiving);
  assert.equal(fb1.response.status, 200);
  assert.equal(fb1.body.status, "recorded");
  const fbDup = await postJson("/v1/home/feedback", fbPayload, authLiving);
  assert.equal(fbDup.response.status, 200);
  assert.equal(fbDup.body.status, "duplicate");
  const fbConflict = await postJson(
    "/v1/home/feedback",
    { ...fbPayload, feedback: "dislike" },
    authLiving
  );
  assert.equal(fbConflict.response.status, 409);

  const impEventId = crypto.randomUUID();
  const impPayload = {
    impressions: [
      {
        eventId: impEventId,
        snapshotId: "snap_home_1",
        rowId: "row_picks",
        position: 2,
        itemId: "imdb:tt0133093",
        interaction: "exposure",
        visible: true,
        viewedMs: 1800,
      },
    ],
  };
  const imp1 = await postJson("/v1/home/impressions", impPayload, authLiving);
  assert.equal(imp1.response.status, 200);
  assert.equal(imp1.body.recorded, 1);
  const impDup = await postJson("/v1/home/impressions", impPayload, authLiving);
  assert.equal(impDup.response.status, 200);
  assert.equal(impDup.body.recorded, 0);
  assert.equal(impDup.body.duplicates, 1);

  // 7. Single-aggregator AIOStreams provider mutation invalidates prior source selections (409 stale)
  const providerUpdate = await setProfileProviders(
    ugoosLivingRoom,
    [providerDescriptor("org.aio", "AIOStreams", "https://aio-single.example/manifest.json")],
    1
  );
  assert.equal(providerUpdate.revision, 2);

  // Old candidate from revision 1 is now stale (409)
  const staleResolve = await postJson(
    "/v1/sources/resolve",
    {
      queryId: completeFrame.queryId,
      candidateId: ddpCandidate.candidateId,
      attemptId: crypto.randomUUID(),
    },
    authLiving
  );
  assert.equal(staleResolve.response.status, 409);
  assert.equal(staleResolve.body.error, "source_selection_stale");

  // Single-aggregator query-stream finishes immediately without waiting for deadlines
  const aioStart = Date.now();
  const aioStreamRes = await postJson(
    "/v1/sources/query-stream",
    {
      type: "movie",
      id: "tt0133093",
      deviceProfile: "am6b-plus-p3i",
      firstAcceptableMs: 4000,
      maxWaitMs: 10000,
    },
    authLiving
  );
  assert.equal(aioStreamRes.response.status, 200);
  assert.ok(Date.now() - aioStart < 2000);
  const aioFrames = aioStreamRes.text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const aioComplete = aioFrames.find((f) => f.type === "complete");
  assert.equal(aioComplete.totalProviders, 1);
  assert.equal(aioComplete.settledProviders, 1);
  assert.equal(aioComplete.timedOut, false);

  // 8. History clear atomically purges behavioral/selection state and advances historyGeneration
  const clearedRes = await httpRequest("/api/profile/history", {
    method: "DELETE",
    headers: {
      cookie: ugoosLivingRoom.managementCookie,
      "x-jumpgate-csrf": ugoosLivingRoom.managementCsrf,
    },
  });
  assert.equal(clearedRes.response.status, 200);
  assert.equal(clearedRes.body.historyGeneration, 2);

  const afterClearDelta = await httpRequest("/v1/history/changes?since=0", { headers: authAbroad });
  assert.equal(afterClearDelta.response.status, 200);
  assert.equal(afterClearDelta.body.historyGeneration, 2);
  assert.equal(afterClearDelta.body.changes.length, 0);
});
