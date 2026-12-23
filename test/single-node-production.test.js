"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { createStorageRuntime, loadStorageConfig } = require("../lib/storage");
const { fingerprintExactUrl, hashOpaqueValue } = require("../lib/source-context");

let Database = null;
try {
  Database = require("better-sqlite3");
} catch (_error) {
  // Process tests are skipped when better-sqlite3 is not installed.
}

const ROOT = path.resolve(__dirname, "..");
const TOKEN_PEPPER = Buffer.alloc(32, 0x61).toString("base64url");
const ENVELOPE_KEY = Buffer.alloc(32, 0x62).toString("base64url");
const CONFIG_SECRET = "single-node-production-config-secret";
const PUBLIC_BASE_URL = "https://single-node.example";
const START_TIMEOUT_MS = 30_000;

function sqliteTest(name, callback) {
  test(name, { skip: Database ? false : "better-sqlite3 is not installed" }, callback);
}

async function reservePort() {
  const server = http.createServer((_req, res) => res.writeHead(204).end());
  await new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", resolve);
    server.once("error", reject);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  );
  return port;
}

function buildSingleNodeEnv(databasePath, port, overrides = {}) {
  const env = { ...process.env };
  for (const key of [
    "DATABASE_URL",
    "REDIS_URL",
    "JUMPGATE_PROVIDER_MUTATION_MODE",
    "JUMPGATE_POSTGRES_MIGRATION_CEILING",
    "JUMPGATE_REDIS_PLAYBACK_WRITE_VERSION",
    "JUMPGATE_REDIS_PLAYBACK_CLAIM_ROLLOUT_MODE",
    "JUMPGATE_SUBTITLE_S3_BUCKET",
    "JUMPGATE_SUBTITLE_S3_REGION",
    "JUMPGATE_SUBTITLE_S3_ENDPOINT",
    "JUMPGATE_SUBTITLE_S3_FORCE_PATH_STYLE",
    "JUMPGATE_SUBTITLE_S3_PRIVACY_MODE",
    "JUMPGATE_SUBTITLE_PERMANENT_ERASURE_MODE",
    "JUMPGATE_SUBTITLE_S3_ACCESS_KEY_ID",
    "JUMPGATE_SUBTITLE_S3_SECRET_ACCESS_KEY",
    "JUMPGATE_SUBTITLE_OBJECT_KEY_CURRENT_ID",
    "JUMPGATE_SUBTITLE_OBJECT_KEY_KEYRING",
    "JUMPGATE_UAT_MODE",
    "JUMPGATE_UAT_VOBSUB_FIXTURE",
    "TRAKT_CLIENT_ID",
    "TRAKT_CLIENT_SECRET",
  ]) {
    delete env[key];
  }
  Object.assign(env, {
    NODE_ENV: "production",
    JUMPGATE_SINGLE_NODE: "1",
    HOST: "127.0.0.1",
    PORT: String(port),
    PUBLIC_BASE_URL,
    JUMPGATE_TRUST_PROXY: "1",
    JUMPGATE_DURABLE_DRIVER: "sqlite",
    JUMPGATE_TTL_DRIVER: "memory",
    JUMPGATE_SQLITE_PATH: databasePath,
    CONFIG_SECRET,
    JUMPGATE_TOKEN_PEPPER: TOKEN_PEPPER,
    JUMPGATE_ENVELOPE_PRIMARY_KEY_ID: "single-node-key",
    JUMPGATE_ENVELOPE_KEYRING: JSON.stringify([
      { id: "single-node-key", key: ENVELOPE_KEY },
    ]),
  });
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

async function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("bridge process did not exit")), timeoutMs)
    ),
  ]);
}

async function runUntilExit(env) {
  const output = [];
  const child = spawn(process.execPath, ["index.js"], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => output.push(chunk.toString("utf8")));
  child.stderr.on("data", (chunk) => output.push(chunk.toString("utf8")));
  try {
    await waitForExit(child, 15_000);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await waitForExit(child, 5_000).catch(() => {});
    }
  }
  return { exitCode: child.exitCode, output: output.join("") };
}

async function startSingleNodeBridge(databasePath, overrides = {}) {
  const port = await reservePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const output = [];
  const child = spawn(process.execPath, ["index.js"], {
    cwd: ROOT,
    env: buildSingleNodeEnv(databasePath, port, overrides),
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => output.push(chunk.toString("utf8")));
  child.stderr.on("data", (chunk) => output.push(chunk.toString("utf8")));

  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    try {
      await waitForExit(child, 5_000);
    } catch (error) {
      child.kill("SIGKILL");
      await waitForExit(child, 5_000).catch(() => {});
      throw error;
    }
  }

  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error("single-node bridge exited during startup:\n" + output.join(""));
    }
    try {
      const response = await fetch(baseUrl + "/health/ready");
      if (response.status === 200) {
        return { baseUrl, child, output, stop };
      }
    } catch (_error) {
      // Wait for listener readiness.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await stop();
  throw new Error("single-node bridge readiness timed out:\n" + output.join(""));
}

async function requestJson(baseUrl, pathname, options = {}) {
  const response = await fetch(baseUrl + pathname, options);
  const text = await response.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch (_error) {
      body = text;
    }
  }
  return { response, body, text };
}

sqliteTest(
  "single-node production rejects missing SQLite path, HTTP PUBLIC_BASE_URL, and missing secrets",
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jumpgate-single-node-fail-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "jumpgate.sqlite3");

    const httpOrigin = await runUntilExit(
      buildSingleNodeEnv(databasePath, await reservePort(), {
        PUBLIC_BASE_URL: "http://single-node.example",
      })
    );
    assert.notEqual(httpOrigin.exitCode, 0, httpOrigin.output);

    const missingSqlitePath = await runUntilExit(
      buildSingleNodeEnv(databasePath, await reservePort(), {
        JUMPGATE_SQLITE_PATH: undefined,
      })
    );
    assert.notEqual(missingSqlitePath.exitCode, 0, missingSqlitePath.output);

    const missingConfigSecret = await runUntilExit(
      buildSingleNodeEnv(databasePath, await reservePort(), {
        CONFIG_SECRET: undefined,
      })
    );
    assert.notEqual(missingConfigSecret.exitCode, 0, missingConfigSecret.output);

    const missingPepper = await runUntilExit(
      buildSingleNodeEnv(databasePath, await reservePort(), {
        JUMPGATE_TOKEN_PEPPER: undefined,
      })
    );
    assert.notEqual(missingPepper.exitCode, 0, missingPepper.output);

    // Default NODE_ENV=production without JUMPGATE_SINGLE_NODE still fails closed on sqlite/memory.
    const withoutOptIn = await runUntilExit(
      buildSingleNodeEnv(databasePath, await reservePort(), {
        JUMPGATE_SINGLE_NODE: undefined,
        TRAKT_CLIENT_SECRET: "present-for-default-prod",
      })
    );
    assert.notEqual(withoutOptIn.exitCode, 0, withoutOptIn.output);
  }
);

sqliteTest(
  "single-node production boots cleanly with HSTS, Secure cookies, pairing, persistence, and optional Trakt",
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jumpgate-single-node-live-"));
    const instances = [];
    t.after(async () => {
      for (const instance of instances) await instance.stop().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const databasePath = path.join(dir, "jumpgate.sqlite3");

    // Boot WITHOUT TRAKT_CLIENT_SECRET, DATABASE_URL, REDIS_URL, or S3.
    const bridge = await startSingleNodeBridge(databasePath);
    instances.push(bridge);

    const live = await requestJson(bridge.baseUrl, "/health/live");
    assert.equal(live.response.status, 200);
    assert.deepEqual(live.body, { ok: true, status: "live" });
    assert.equal(
      live.response.headers.get("strict-transport-security"),
      "max-age=31536000; includeSubDomains"
    );

    const ready = await requestJson(bridge.baseUrl, "/health/ready");
    assert.equal(ready.response.status, 200);
    assert.deepEqual(ready.body, { ok: true, status: "ready" });

    const version = await requestJson(bridge.baseUrl, "/version");
    assert.equal(version.response.status, 200);
    assert.equal(version.body.version, require("../package.json").version);

    // Development-only /test-encrypt remains disabled in production single-node mode.
    const encryptRoute = await requestJson(bridge.baseUrl, "/test-encrypt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ v: 2 }),
    });
    assert.equal(encryptRoute.response.status, 404);

    // Generate an initial profile config via the real /configure/generate endpoint.
    const generated = await requestJson(bridge.baseUrl, "/configure/generate", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: PUBLIC_BASE_URL,
      },
      body: JSON.stringify({
        name: "Single-Node Profile",
        settings: { subtitle_languages: "en", subtitles_enabled: true },
      }),
    });
    assert.equal(generated.response.status, 200, JSON.stringify(generated.body));
    assert.ok(generated.body.config);

    // Pair device and verify Secure management cookie + HTTPS addon URL.
    const issued = await requestJson(bridge.baseUrl, "/pair/device/code", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(issued.response.status, 200);

    const activated = await requestJson(bridge.baseUrl, "/pair/activate", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: PUBLIC_BASE_URL,
      },
      body: JSON.stringify({
        userCode: issued.body.userCode,
        config: generated.body.config,
        activationRetryToken: crypto.randomBytes(32).toString("base64url"),
      }),
    });
    assert.equal(activated.response.status, 200, JSON.stringify(activated.body));
    const setCookieHeader = activated.response.headers.get("set-cookie") || "";
    assert.match(setCookieHeader, /^jg_management_session=/);
    assert.match(setCookieHeader, /;\s*Secure\b/i);
    assert.match(setCookieHeader, /;\s*HttpOnly\b/i);
    assert.ok(activated.body.manifestUrl.startsWith(PUBLIC_BASE_URL + "/_c/"));
    const managementCookie = setCookieHeader.split(";", 1)[0];

    const redeemed = await requestJson(bridge.baseUrl, "/pair/device/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceCode: issued.body.deviceCode }),
    });
    assert.equal(redeemed.response.status, 200, JSON.stringify(redeemed.body));
    assert.ok(redeemed.body.deviceToken);

    // Import providers and verify manifest renders cleanly.
    const imported = await requestJson(bridge.baseUrl, "/api/profile/providers", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        origin: PUBLIC_BASE_URL,
        cookie: managementCookie,
        "x-jumpgate-csrf": activated.body.managementCsrf,
      },
      body: JSON.stringify({
        expectedRevision: 0,
        descriptors: [
          {
            transportUrl: "https://provider.example/manifest.json",
            manifest: {
              id: "org.jumpgate.single.node.provider",
              version: "1.0.0",
              name: "Single-Node Provider",
              types: ["movie"],
              resources: ["stream", "subtitles"],
            },
          },
        ],
      }),
    });
    assert.equal(imported.response.status, 200, JSON.stringify(imported.body));
    assert.equal(imported.body.revision, 1);

    const manifestPath = new URL(activated.body.manifestUrl).pathname;
    const manifest = await requestJson(bridge.baseUrl, manifestPath);
    assert.equal(manifest.response.status, 200);
    assert.equal(manifest.body.id, "com.jumpgate.bridge");

    // Trakt connect fails closed (both AJAX and form protocols) when TRAKT_CLIENT_SECRET is omitted.
    const traktDisabledAjax = await requestJson(bridge.baseUrl, "/api/profile/trakt/connect", {
      method: "POST",
      headers: {
        origin: PUBLIC_BASE_URL,
        cookie: managementCookie,
        "x-jumpgate-csrf": activated.body.managementCsrf,
      },
    });
    assert.equal(traktDisabledAjax.response.status, 503, JSON.stringify(traktDisabledAjax.body));
    assert.deepEqual(traktDisabledAjax.body, { ok: false, error: "trakt_not_configured" });

    const traktDisabledForm = await fetch(bridge.baseUrl + "/api/profile/trakt/connect", {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: PUBLIC_BASE_URL,
        cookie: managementCookie,
      },
      body: new URLSearchParams({ csrf: activated.body.managementCsrf }).toString(),
    });
    assert.equal(traktDisabledForm.status, 303);
    const formLocation = new URL(
      traktDisabledForm.headers.get("location") || "",
      PUBLIC_BASE_URL
    );
    assert.equal(formLocation.pathname, "/configure");
    assert.equal(
      formLocation.searchParams.get("error"),
      "Trakt is not configured on this Bridge instance."
    );

    // Restart Bridge with TRAKT_CLIENT_SECRET configured; verify SQLite durability + Trakt launch.
    await bridge.stop();
    const restarted = await startSingleNodeBridge(databasePath, {
      TRAKT_CLIENT_SECRET: "single-node-test-trakt-secret",
    });
    instances.push(restarted);

    // Persisted profile + device survive restart in SQLite.
    const manifestAfterRestart = await requestJson(restarted.baseUrl, manifestPath);
    assert.equal(manifestAfterRestart.response.status, 200);

    // Pair another code on the existing config blob to get a fresh management session after restart.
    const configBlob = manifestPath.split("/")[2];
    const issued2 = await requestJson(restarted.baseUrl, "/pair/device/code", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(issued2.response.status, 200);
    const activated2 = await requestJson(restarted.baseUrl, "/pair/activate", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: PUBLIC_BASE_URL,
      },
      body: JSON.stringify({
        userCode: issued2.body.userCode,
        config: configBlob,
        activationRetryToken: crypto.randomBytes(32).toString("base64url"),
      }),
    });
    assert.equal(activated2.response.status, 200, JSON.stringify(activated2.body));
    const cookie2 = (activated2.response.headers.get("set-cookie") || "").split(";", 1)[0];

    const providersAfterRestart = await requestJson(restarted.baseUrl, "/api/profile/providers", {
      headers: {
        cookie: cookie2,
        "x-jumpgate-csrf": activated2.body.managementCsrf,
      },
    });
    assert.equal(providersAfterRestart.response.status, 200);
    assert.equal(providersAfterRestart.body.revision, 1);
    assert.equal(providersAfterRestart.body.providers.length, 1);

    const traktEnabled = await requestJson(restarted.baseUrl, "/api/profile/trakt/connect", {
      method: "POST",
      headers: {
        origin: PUBLIC_BASE_URL,
        cookie: cookie2,
        "x-jumpgate-csrf": activated2.body.managementCsrf,
      },
    });
    assert.equal(traktEnabled.response.status, 200, JSON.stringify(traktEnabled.body));
    assert.equal(traktEnabled.body.ok, true);
    assert.equal(traktEnabled.body.url, "/api/profile/trakt/connect/continue");
  }
);

sqliteTest(
  "single-node production storage runtime supports SQLite durable history and in-memory subtitle delivery",
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jumpgate-single-node-storage-"));
    const databasePath = path.join(dir, "jumpgate.sqlite3");
    const config = loadStorageConfig({
      NODE_ENV: "production",
      JUMPGATE_SINGLE_NODE: "1",
      JUMPGATE_SQLITE_PATH: databasePath,
      JUMPGATE_TOKEN_PEPPER: TOKEN_PEPPER,
      JUMPGATE_ENVELOPE_PRIMARY_KEY_ID: "single-node-key",
      JUMPGATE_ENVELOPE_KEYRING: JSON.stringify([
        { id: "single-node-key", key: ENVELOPE_KEY },
      ]),
    });
    const runtime = await createStorageRuntime(config);
    t.after(async () => {
      await runtime.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const health = await runtime.healthCheck();
    assert.equal(health.status, "ready");
    assert.equal(health.durableDriver, "sqlite");
    assert.equal(health.ttlDriver, "memory");

    // Durable profile + history write in SQLite.
    const createdProfile = await runtime.repositories.profiles.create({ displayName: "Single Node" });
    const profileId = createdProfile.profile ? createdProfile.profile.id : createdProfile.id;
    const contentKey = hashOpaqueValue("movie:tt0133093");
    const now = Date.now();
    const historySaved = await runtime.repositories.history.upsert(
      profileId,
      {
        contentKey,
        canonicalIdentity: { provider: "imdb", id: "tt0133093", mediaType: "movie" },
        displaySnapshot: { title: "The Matrix" },
        playbackSnapshot: { providerId: "provider_single_node", subtitleLanguages: ["en"] },
        positionMs: 120000,
        durationMs: 8160000,
        watchedMs: 120000,
        completed: false,
        lastPlayedAt: now,
      },
      0
    );
    assert.equal(historySaved.contentKey, contentKey);

    // In-memory playback context + claim work without Redis.
    const mediaUrl = "https://media.example/single-node-movie.mkv";
    const recorded = await runtime.repositories.playbackContexts.record(profileId, {
      contentKey,
      canonicalIdentity: {
        provider: "imdb",
        id: "tt0133093",
        mediaType: "movie",
        season: null,
        episode: null,
        confidence: "canonical",
        provenance: "metadata-request",
      },
      traktEligible: true,
      request: {
        resource: "stream",
        type: "movie",
        metaId: "tt0133093",
        videoId: "tt0133093",
        metaProvider: "imdb",
        streamProvider: "provider_single_node",
      },
      display: { title: "The Matrix", year: 1999 },
      source: { type: "url", provider: "provider_single_node", url: mediaUrl },
      fingerprints: [fingerprintExactUrl(mediaUrl)],
      inlineSubtitles: [],
    });
    assert.ok(recorded && recorded.contextId);

    // In-memory subtitle object store works without S3.
    const subtitleBytes = Buffer.from(
      "1\n00:00:01,000 --> 00:00:02,000\nHello single-node\n",
      "utf8"
    );
    const subtitleKey = runtime.subtitleObjectStore.createKey([
      profileId,
      "artifact-single-node",
      "part-0",
    ]);
    const stored = await runtime.subtitleObjectStore.put(subtitleKey, subtitleBytes, {
      contentType: "application/x-subrip; charset=utf-8",
    });
    assert.equal(stored.contentLength, subtitleBytes.length);
    const loaded = await runtime.subtitleObjectStore.get(subtitleKey, {
      checksumSha256: stored.checksumSha256,
      contentLength: stored.contentLength,
    });
    assert.equal(Buffer.from(loaded.body).toString("utf8"), subtitleBytes.toString("utf8"));
    const deleted = await runtime.subtitleObjectStore.delete(subtitleKey);
    assert.equal(deleted.deleted, true);
  }
);

test("self-host docker-compose keeps optional profiles decoupled without unconditional required interpolation", () => {
  const composePath = path.join(ROOT, "deploy", "selfhost", "docker-compose.yml");
  const compose = fs.readFileSync(composePath, "utf8");

  // Docker Compose evaluates ${VAR:?err} and ${VAR?err} before filtering --profile.
  assert.doesNotMatch(
    compose,
    /\$\{[A-Za-z0-9_]+:?\?/,
    "docker-compose.yml must not use unconditional required interpolation that blocks inactive profiles"
  );
  assert.match(compose, /JUMPGATE_SINGLE_NODE:\s*"1"/);
  assert.match(compose, /NODE_ENV:\s*production/);
  assert.match(compose, /JUMPGATE_DOMAIN:\s*"\$\{JUMPGATE_DOMAIN:-\}"/);
  assert.match(compose, /TUNNEL_TOKEN:\s*"\$\{CLOUDFLARE_TUNNEL_TOKEN:-\}"/);
  assert.match(compose, /profiles:\s*\r?\n\s*-\s*caddy/);
  assert.match(compose, /profiles:\s*\r?\n\s*-\s*tunnel/);
});
