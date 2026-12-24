"use strict";

const { fingerprintStream } = require("./source-context");

const AM6B_PLUS_P3I_PROFILE = Object.freeze({
  id: "am6b-plus-p3i",
  soc: "amlogic-s922x-j",
  display: "sony-xr-98x90l",
  supportedVideoCodecs: Object.freeze(["hevc", "h264", "vc1", "vp9", "mpeg2"]),
  quarantinedVideoCodecs: Object.freeze(["av1"]),
  nativeDisplayHdrFormats: Object.freeze(["dv", "hdr10", "hlg", "sdr"]),
  losslessAudioCodecs: Object.freeze(["truehd", "dts_hd_ma", "dts_x", "pcm", "flac"]),
  lossyAudioCodecs: Object.freeze(["eac3", "ac3", "dts", "aac", "opus"]),
  supportsMultichannelPcm: true,
  supportsBitstreaming: true,
});

const DEVICE_PROFILES = Object.freeze({
  "am6b-plus-p3i": AM6B_PLUS_P3I_PROFILE,
  "android-tv": Object.freeze({
    id: "android-tv",
    soc: "generic-android-tv",
    display: "generic-hdr",
    supportedVideoCodecs: Object.freeze(["av1", "hevc", "h264", "vp9", "mpeg2"]),
    quarantinedVideoCodecs: Object.freeze([]),
    nativeDisplayHdrFormats: Object.freeze(["dv", "hdr10_plus", "hdr10", "hlg", "sdr"]),
    losslessAudioCodecs: Object.freeze(["truehd", "dts_hd_ma", "dts_x", "pcm", "flac"]),
    lossyAudioCodecs: Object.freeze(["eac3", "ac3", "dts", "aac", "opus"]),
    supportsMultichannelPcm: true,
    supportsBitstreaming: true,
  }),
  generic: Object.freeze({
    id: "generic",
    soc: "generic",
    display: "generic",
    supportedVideoCodecs: Object.freeze(["av1", "hevc", "h264", "vp9", "vc1", "mpeg2"]),
    quarantinedVideoCodecs: Object.freeze([]),
    nativeDisplayHdrFormats: Object.freeze(["dv", "hdr10_plus", "hdr10", "hlg", "sdr"]),
    losslessAudioCodecs: Object.freeze(["truehd", "dts_hd_ma", "dts_x", "pcm", "flac"]),
    lossyAudioCodecs: Object.freeze(["eac3", "ac3", "dts", "aac", "opus"]),
    supportsMultichannelPcm: true,
    supportsBitstreaming: false,
  }),
});

const LOSSLESS_AUDIO_SET = new Set(["truehd", "dts_hd_ma", "dts_x", "pcm", "flac"]);

const AUDIO_SCORE = Object.freeze({
  truehd_atmos: 400,
  dts_x: 395,
  truehd: 385,
  dts_hd_ma: 380,
  pcm_multi: 360,
  flac_multi: 355,
  pcm_stereo: 320,
  flac_stereo: 315,
  // Lossy DD+ Atmos MUST remain far below every lossless codec so lossy DD+
  // is never preferred over TrueHD, DTS-HD MA, DTS:X, or multichannel PCM
  // solely because of an Atmos tag.
  eac3_atmos: 210,
  eac3: 190,
  dts: 180,
  ac3: 160,
  aac: 120,
  opus: 120,
  unknown: 80,
});

const RESOLUTION_SCORE = Object.freeze({
  2160: 400,
  1080: 260,
  720: 120,
  576: 40,
  480: 40,
});

const SOURCE_TYPE_SCORE = Object.freeze({
  remux: 140,
  bluray: 90,
  web_dl: 70,
  webrip: 45,
  hdtv: 20,
  unknown: 0,
  cam: -300,
});

const LANGUAGE_PATTERNS = Object.freeze([
  ["en", /\b(?:eng|english)\b/i],
  ["es", /\b(?:spa|esp|spanish|latino|castellano|espanol)\b/i],
  ["fr", /\b(?:fre|fra|french|vff|vfq|truefrench)\b/i],
  ["de", /\b(?:ger|deu|german|deutsch)\b/i],
  ["it", /\b(?:ita|italian|italiano)\b/i],
  ["pt", /\b(?:por|portuguese|pt-br|dublado)\b/i],
  ["ja", /\b(?:jpn|japanese)\b/i],
  ["ko", /\b(?:kor|korean)\b/i],
  ["zh", /\b(?:chi|zho|chinese|mandarin|cantonese)\b/i],
  ["multi", /\b(?:multi|dual[\s._-]?audio)\b/i],
]);

function safeText(value, maxLength = 512) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, maxLength);
}

function collectDescriptorText(stream) {
  if (!stream || typeof stream !== "object") return "";
  const parts = [
    safeText(stream.name, 256),
    safeText(stream.title, 512),
    safeText(stream.description, 512),
  ];
  if (stream.behaviorHints && typeof stream.behaviorHints === "object") {
    parts.push(safeText(stream.behaviorHints.filename, 512));
    parts.push(safeText(stream.behaviorHints.bingeGroup, 256));
  }
  return parts.filter(Boolean).join(" ");
}

function parseSizeFromText(text) {
  const match = text.match(/\b(\d+(?:\.\d{1,2})?)\s*(TiB|TB|GiB|GB|MiB|MB)\b/i);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = match[2].toLowerCase();
  const multiplier =
    unit === "tib" || unit === "tb"
      ? 1024 ** 4
      : unit === "gib" || unit === "gb"
        ? 1024 ** 3
        : 1024 ** 2;
  const bytes = Math.round(amount * multiplier);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}

function detectVideoCodec(text) {
  if (/(?:^|[^a-z0-9])(?:av1|av01)(?:[^a-z0-9]|$)/i.test(text)) return "av1";
  if (/\b(?:hevc|h\.?265|x265|hev1|hvc1)\b/i.test(text)) return "hevc";
  if (/\b(?:avc|h\.?264|x264|avc1)\b/i.test(text)) return "h264";
  if (/\bvp9\b/i.test(text)) return "vp9";
  if (/\bvc-?1\b/i.test(text)) return "vc1";
  if (/\bmpeg-?2\b/i.test(text)) return "mpeg2";
  return "unknown";
}

function detectResolutionHeight(text) {
  if (/\b(?:2160p|4k|uhd)\b/i.test(text)) return 2160;
  if (/\b1080[pi]\b/i.test(text)) return 1080;
  if (/\b720p\b/i.test(text)) return 720;
  if (/\b576[pi]\b/i.test(text)) return 576;
  if (/\b480[pi]\b/i.test(text)) return 480;
  return null;
}

function detectSourceType(text) {
  if (/\b(?:cam|hdcam|ts|telesync|hdts|telecine)\b/i.test(text)) return "cam";
  if (/\bremux\b/i.test(text)) return "remux";
  if (/\b(?:blu-?ray|bdrip|brrip|uhd[\s._-]*blu-?ray)\b/i.test(text)) return "bluray";
  if (/\bweb[\s._-]*dl\b/i.test(text)) return "web_dl";
  if (/\bwebrip\b/i.test(text)) return "webrip";
  if (/\bhdtv\b/i.test(text)) return "hdtv";
  return "unknown";
}

function detectHdrAndDv(text) {
  const hdrFormats = [];
  const dvAdvertised =
    /(?:^|[^a-z0-9])(?:dovi|dolby[\s._-]*vision|dv)(?:[^a-z0-9]|$)/i.test(text) ||
    /\bdv(?:he|h1)\./i.test(text);
  const hdr10Plus = /\bhdr10(?:\s*\+(?![a-z0-9])|\s*plus\b)/i.test(text);
  const hdr10 =
    /\bhdr10(?!(?:\s*\+|\s*plus\b))\b/i.test(text) || /\bhdr\b/i.test(text);
  const hlg = /\bhlg\b/i.test(text);

  if (dvAdvertised) hdrFormats.push("dv");
  if (hdr10Plus) hdrFormats.push("hdr10_plus");
  if (hdr10 && !hdrFormats.includes("hdr10")) hdrFormats.push("hdr10");
  if (hlg) hdrFormats.push("hlg");
  if (hdrFormats.length === 0) hdrFormats.push("sdr");

  let dvProfile = "unknown";
  if (dvAdvertised) {
    if (/\b(?:profile[\s._-]*7|p7|dvhe\.07|dvh1\.07)\b/i.test(text)) dvProfile = "p7";
    else if (/\b(?:profile[\s._-]*8|p8|dvhe\.08|dvh1\.08)\b/i.test(text)) dvProfile = "p8";
    else if (/\b(?:profile[\s._-]*5|p5|dvhe\.05|dvh1\.05)\b/i.test(text)) dvProfile = "p5";
  }

  return {
    hdrFormats: Object.freeze(hdrFormats),
    dolbyVision: Object.freeze({
      advertised: dvAdvertised,
      profile: dvProfile,
      // Never infer FEL from filename or advertised DV tags; enhancement layer
      // remains "unknown" until verified by probe/playback observation.
      enhancementLayer: "unknown",
      felVerified: false,
    }),
  };
}

function detectAudio(text) {
  let audioCodec = "unknown";
  if (/\btruehd\b/i.test(text)) audioCodec = "truehd";
  else if (/\bdts[\s._:-]*x\b/i.test(text)) audioCodec = "dts_x";
  else if (/\bdts[\s._-]*hd[\s._-]*ma\b|\bdts-hdma\b/i.test(text)) audioCodec = "dts_hd_ma";
  else if (/\bl?pcm\b/i.test(text)) audioCodec = "pcm";
  else if (/\bflac\b/i.test(text)) audioCodec = "flac";
  else if (
    /\bdd\+(?![a-z0-9])|\b(?:ddp|e-?ac-?3|eac3|dolby[\s._-]*digital[\s._-]*plus)\b/i.test(text)
  ) {
    audioCodec = "eac3";
  } else if (/\bdts\b/i.test(text)) audioCodec = "dts";
  else if (/\b(?:ac-?3|dd\s*5\.1|dd5\.1|dolby[\s._-]*digital)\b/i.test(text)) audioCodec = "ac3";
  else if (/\bopus\b/i.test(text)) audioCodec = "opus";
  else if (/\baac\b/i.test(text)) audioCodec = "aac";

  const audioAtmos = /\batmos\b/i.test(text);
  let audioChannels = "unknown";
  if (/\b7\.1\b/.test(text)) audioChannels = "7.1";
  else if (/\b5\.1\b/.test(text)) audioChannels = "5.1";
  else if (/\b2\.0\b|\bstereo\b/i.test(text)) audioChannels = "2.0";
  else if (/\b1\.0\b|\bmono\b/i.test(text)) audioChannels = "1.0";

  return {
    audioCodec,
    audioLossless: LOSSLESS_AUDIO_SET.has(audioCodec),
    audioAtmos,
    audioChannels,
  };
}

function detectLanguages(text) {
  const languages = [];
  for (const [code, pattern] of LANGUAGE_PATTERNS) {
    if (pattern.test(text)) languages.push(code);
  }
  return Object.freeze(languages);
}

function detectCached(text) {
  if (/(?:⚡|\[(?:rd|ad|pm|tb|ed|dl)\+\]|\b(?:instant|cached)\b)/i.test(text)) return true;
  if (/(?:\[(?:rd|ad|pm|tb)\s+download\]|\buncached\b)/i.test(text)) return false;
  return "unknown";
}

function inspectAdvertisedQuality(stream) {
  const text = collectDescriptorText(stream);
  const videoCodec = detectVideoCodec(text);
  const resolutionHeight = detectResolutionHeight(text);
  const sourceType = detectSourceType(text);
  const { hdrFormats, dolbyVision } = detectHdrAndDv(text);
  const audio = detectAudio(text);
  const languages = detectLanguages(text);
  const cached = detectCached(text);

  let fileSizeBytes = null;
  if (
    stream &&
    stream.behaviorHints &&
    Number.isSafeInteger(stream.behaviorHints.videoSize) &&
    stream.behaviorHints.videoSize > 0
  ) {
    fileSizeBytes = stream.behaviorHints.videoSize;
  } else {
    fileSizeBytes = parseSizeFromText(text);
  }

  return Object.freeze({
    videoCodec,
    resolutionHeight,
    sourceType,
    hdrFormats,
    dolbyVision,
    audioCodec: audio.audioCodec,
    audioLossless: audio.audioLossless,
    audioAtmos: audio.audioAtmos,
    audioChannels: audio.audioChannels,
    languages,
    cached,
    fileSizeBytes,
    evidenceSource: "advertised_tag",
  });
}

function createEmptyObservedFormat() {
  return Object.freeze({
    status: "unobserved",
    evidenceSource: "unknown",
    videoCodec: "unknown",
    hdrFormat: "unknown",
    dvProfile: "unknown",
    dvEnhancementLayer: "unknown",
    audioCodec: "unknown",
    audioChannels: "unknown",
  });
}

function createEmptyVerifiedOutput() {
  return Object.freeze({
    status: "unverified",
    evidenceSource: "unknown",
    displayMode: "unknown",
    hdrActive: "unknown",
    dvActive: "unknown",
    dvMode: "unknown",
    audioPassthrough: "unknown",
  });
}

function scoreAudio(quality, profile) {
  const codec = quality.audioCodec;
  const isMulti = quality.audioChannels === "7.1" || quality.audioChannels === "5.1";
  if (codec === "truehd") {
    return quality.audioAtmos ? AUDIO_SCORE.truehd_atmos : AUDIO_SCORE.truehd;
  }
  if (codec === "dts_x") return AUDIO_SCORE.dts_x;
  if (codec === "dts_hd_ma") return AUDIO_SCORE.dts_hd_ma;
  if (codec === "pcm") {
    return profile.supportsMultichannelPcm && isMulti
      ? AUDIO_SCORE.pcm_multi
      : AUDIO_SCORE.pcm_stereo;
  }
  if (codec === "flac") {
    return profile.supportsMultichannelPcm && isMulti
      ? AUDIO_SCORE.flac_multi
      : AUDIO_SCORE.flac_stereo;
  }
  if (codec === "eac3") {
    return quality.audioAtmos ? AUDIO_SCORE.eac3_atmos : AUDIO_SCORE.eac3;
  }
  return AUDIO_SCORE[codec] ?? AUDIO_SCORE.unknown;
}

function scoreVideoAndHdr(quality, profile, preferences) {
  let score = RESOLUTION_SCORE[quality.resolutionHeight] ?? 100;
  score += SOURCE_TYPE_SCORE[quality.sourceType] ?? 0;

  if (quality.videoCodec === "hevc") score += 40;
  else if (quality.videoCodec === "h264") score += 25;
  else if (quality.videoCodec !== "unknown" && quality.videoCodec !== "av1") score += 10;

  const hasDv = quality.hdrFormats.includes("dv");
  const hasHdr10 = quality.hdrFormats.includes("hdr10");
  const hasHdr10Plus = quality.hdrFormats.includes("hdr10_plus");
  const hasHlg = quality.hdrFormats.includes("hlg");

  if (hasDv) {
    // Do NOT add any speculative FEL bonus from tags.
    score += 160;
    if (hasHdr10) score += 10;
  } else if (hasHdr10Plus && !profile.nativeDisplayHdrFormats.includes("hdr10_plus")) {
    score += preferences.allowHdr10PlusVs10 ? 115 : 105;
  } else if (hasHdr10) {
    score += 110;
  } else if (hasHlg) {
    score += 80;
  } else {
    score += 20;
  }
  return score;
}

function scoreLanguagesAndReliability(quality, preferences, providerScore) {
  let score = 0;
  const preferredAudio = Array.isArray(preferences.preferredAudioLanguages)
    ? preferences.preferredAudioLanguages
    : [];
  if (preferredAudio.length > 0 && quality.languages.length > 0) {
    const exact = preferredAudio.some((lang) => quality.languages.includes(lang));
    if (exact) score += 80;
    else if (quality.languages.includes("multi")) score += 30;
  }
  if (quality.cached === true) score += 60;
  else if (quality.cached === false) score -= 150;

  if (typeof providerScore === "number" && Number.isFinite(providerScore)) {
    const bounded = Math.max(0, Math.min(1, providerScore));
    score += Math.round(bounded * 40);
  }
  return score;
}

function buildDisplayLabel(_stream, quality) {
  const parts = [];
  if (quality.resolutionHeight) parts.push(quality.resolutionHeight + "p");
  if (quality.hdrFormats.includes("dv")) parts.push("DV");
  else if (quality.hdrFormats.includes("hdr10_plus")) parts.push("HDR10+");
  else if (quality.hdrFormats.includes("hdr10")) parts.push("HDR10");
  else if (quality.hdrFormats.includes("hlg")) parts.push("HLG");
  if (quality.sourceType !== "unknown") parts.push(quality.sourceType.toUpperCase());
  if (quality.videoCodec !== "unknown") parts.push(quality.videoCodec.toUpperCase());
  if (quality.audioCodec !== "unknown") {
    parts.push(
      quality.audioCodec.toUpperCase() + (quality.audioAtmos ? " Atmos" : "")
    );
  }
  return parts.length > 0 ? parts.join(" · ") : "Stream";
}

function evaluateCandidateForDevice(candidate, options = {}) {
  const profileId = options.deviceProfile || "am6b-plus-p3i";
  const profile = DEVICE_PROFILES[profileId] || AM6B_PLUS_P3I_PROFILE;
  const preferences = options.preferences && typeof options.preferences === "object"
    ? options.preferences
    : {};
  const providerScores = options.providerScores && typeof options.providerScores === "object"
    ? options.providerScores
    : {};

  const stream = candidate.stream;
  const quality = inspectAdvertisedQuality(stream);
  const warnings = [];

  const isQuarantined = profile.quarantinedVideoCodecs.includes(quality.videoCodec);
  let quarantineReason = null;
  if (isQuarantined) {
    quarantineReason = "unsupported_codec_" + quality.videoCodec;
    warnings.push(quality.videoCodec + "_hardware_decode_unsupported_on_" + profile.id.replaceAll("-", "_"));
  }

  let hdrDelivery = "native";
  if (
    !quality.hdrFormats.includes("dv") &&
    quality.hdrFormats.includes("hdr10_plus") &&
    !profile.nativeDisplayHdrFormats.includes("hdr10_plus")
  ) {
    hdrDelivery = preferences.allowHdr10PlusVs10 ? "vs10_conversion" : "hdr10_base_layer_fallback";
    warnings.push("hdr10_plus_not_native_on_sony_x90l");
  }

  let meetsQualityFloor = !isQuarantined;
  if (
    Number.isSafeInteger(preferences.minResolutionHeight) &&
    (quality.resolutionHeight === null || quality.resolutionHeight < preferences.minResolutionHeight)
  ) {
    meetsQualityFloor = false;
    warnings.push("below_min_resolution_floor");
  }
  if (preferences.requireLosslessAudio === true && !quality.audioLossless) {
    meetsQualityFloor = false;
    warnings.push("below_lossless_audio_floor");
  }

  const audioScore = scoreAudio(quality, profile);
  const videoScore = scoreVideoAndHdr(quality, profile, preferences);
  const auxScore = scoreLanguagesAndReliability(
    quality,
    preferences,
    providerScores[candidate.providerId]
  );
  const totalScore = isQuarantined ? -10_000 + videoScore + audioScore : videoScore + audioScore + auxScore;

  const fingerprints = Array.isArray(candidate.fingerprints) && candidate.fingerprints.length > 0
    ? candidate.fingerprints
    : fingerprintStream(stream);

  return Object.freeze({
    candidateId: candidate.candidateId || null,
    providerId: candidate.providerId,
    providerOrdinal: Number.isSafeInteger(candidate.providerOrdinal) ? candidate.providerOrdinal : 0,
    streamIndex: Number.isSafeInteger(candidate.streamIndex) ? candidate.streamIndex : 0,
    fingerprintKey: fingerprints[0],
    displayLabel: buildDisplayLabel(stream, quality),
    compatibility: isQuarantined ? "quarantined" : "compatible",
    autoSelectable: !isQuarantined && meetsQualityFloor,
    quarantined: isQuarantined,
    quarantineReason,
    meetsQualityFloor,
    hdrDelivery,
    warnings: Object.freeze(warnings),
    score: totalScore,
    advertisedQuality: quality,
    observedFormat: createEmptyObservedFormat(),
    verifiedOutput: createEmptyVerifiedOutput(),
  });
}

function compareRankedCandidates(left, right) {
  if (left.quarantined !== right.quarantined) return left.quarantined ? 1 : -1;
  if (left.meetsQualityFloor !== right.meetsQualityFloor) {
    return left.meetsQualityFloor ? -1 : 1;
  }
  if (left.score !== right.score) return right.score - left.score;
  if (left.advertisedQuality.audioLossless !== right.advertisedQuality.audioLossless) {
    return left.advertisedQuality.audioLossless ? -1 : 1;
  }
  const leftHeight = left.advertisedQuality.resolutionHeight ?? 0;
  const rightHeight = right.advertisedQuality.resolutionHeight ?? 0;
  if (leftHeight !== rightHeight) return rightHeight - leftHeight;
  const leftSize = left.advertisedQuality.fileSizeBytes ?? 0;
  const rightSize = right.advertisedQuality.fileSizeBytes ?? 0;
  if (leftSize !== rightSize) return rightSize - leftSize;
  if (left.providerOrdinal !== right.providerOrdinal) {
    return left.providerOrdinal - right.providerOrdinal;
  }
  if (left.streamIndex !== right.streamIndex) return left.streamIndex - right.streamIndex;
  if (left.fingerprintKey < right.fingerprintKey) return -1;
  if (left.fingerprintKey > right.fingerprintKey) return 1;
  return 0;
}

function rankSourcesForDevice(candidates, options = {}) {
  const evaluated = candidates.map((candidate) => evaluateCandidateForDevice(candidate, options));
  evaluated.sort(compareRankedCandidates);

  const primary = evaluated.filter((item) => item.autoSelectable);
  const alternatives = evaluated.filter((item) => !item.autoSelectable);
  const recommended = primary.length > 0 ? primary[0] : null;
  const downgradeWarning =
    recommended === null && alternatives.length > 0
      ? alternatives.every((item) => item.quarantined)
        ? "only_quarantined_sources_available"
        : "no_source_meets_quality_floor"
      : null;

  return Object.freeze({
    deviceProfile: (DEVICE_PROFILES[options.deviceProfile] || AM6B_PLUS_P3I_PROFILE).id,
    recommended,
    primary: Object.freeze(primary),
    alternatives: Object.freeze(alternatives),
    ranked: Object.freeze(evaluated),
    downgradeWarning,
  });
}

function isAcceptableCandidate(evaluated) {
  return Boolean(
    evaluated &&
      evaluated.autoSelectable === true &&
      evaluated.quarantined === false &&
      evaluated.advertisedQuality &&
      evaluated.advertisedQuality.sourceType !== "cam"
  );
}

function extractSafeTransportPayload(stream, fingerprints) {
  const transport = {};
  for (const stringField of [
    "url",
    "infoHash",
    "ytId",
    "playerFrameUrl",
    "externalUrl",
    "androidTvUrl",
    "tizenUrl",
    "webosUrl",
    "nzbUrl",
  ]) {
    if (typeof stream[stringField] === "string") {
      transport[stringField] = stream[stringField];
    }
  }
  if (Number.isSafeInteger(stream.fileIdx)) transport.fileIdx = stream.fileIdx;
  for (const arrayField of ["fileMustInclude", "nzbUrls", "servers"]) {
    if (Array.isArray(stream[arrayField])) {
      transport[arrayField] = [...stream[arrayField]];
    }
  }
  for (const archiveField of ["rarUrls", "zipUrls", "7zipUrls", "tgzUrls", "tarUrls"]) {
    if (Array.isArray(stream[archiveField])) {
      transport[archiveField] = JSON.parse(JSON.stringify(stream[archiveField]));
    }
  }
  if (stream.behaviorHints && typeof stream.behaviorHints === "object") {
    const hints = stream.behaviorHints;
    if (hints.proxyHeaders && typeof hints.proxyHeaders === "object") {
      transport.proxyHeaders = JSON.parse(JSON.stringify(hints.proxyHeaders));
    }
    if (typeof hints.filename === "string") transport.filename = hints.filename;
    if (Number.isSafeInteger(hints.videoSize) && hints.videoSize > 0) {
      transport.videoSize = hints.videoSize;
    }
    if (typeof hints.videoHash === "string") transport.videoHash = hints.videoHash;
    if (hints.notWebReady === true) transport.notWebReady = true;
  }
  return {
    transport,
    fingerprints: [...fingerprints],
  };
}

function buildCandidateSummary(evaluated) {
  return {
    candidateId: evaluated.candidateId,
    providerId: evaluated.providerId,
    displayLabel: evaluated.displayLabel,
    compatibility: evaluated.compatibility,
    autoSelectable: evaluated.autoSelectable,
    quarantined: evaluated.quarantined,
    quarantineReason: evaluated.quarantineReason,
    meetsQualityFloor: evaluated.meetsQualityFloor,
    hdrDelivery: evaluated.hdrDelivery,
    warnings: [...evaluated.warnings],
    score: evaluated.score,
    advertisedQuality: evaluated.advertisedQuality,
    observedFormat: evaluated.observedFormat,
    verifiedOutput: evaluated.verifiedOutput,
  };
}

module.exports = {
  AM6B_PLUS_P3I_PROFILE,
  DEVICE_PROFILES,
  buildCandidateSummary,
  compareRankedCandidates,
  createEmptyObservedFormat,
  createEmptyVerifiedOutput,
  evaluateCandidateForDevice,
  extractSafeTransportPayload,
  inspectAdvertisedQuality,
  isAcceptableCandidate,
  rankSourcesForDevice,
};
