"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const client = require("../public/configure");

const publicPath = (name) => path.join(__dirname, "..", "public", name);

function descriptor(id, resources, transportUrl) {
  return {
    manifest: { id, name: id, version: "1.0.0", resources },
    transportUrl: transportUrl || `https://${id}.example/manifest.json`,
    flags: { official: false, protected: false },
  };
}

class FakeClassList {
  constructor(names) {
    this.names = new Set(names || []);
  }

  add(...names) {
    for (const name of names) this.names.add(name);
  }

  remove(...names) {
    for (const name of names) this.names.delete(name);
  }

  toggle(name, force) {
    const enabled = force === undefined ? !this.names.has(name) : Boolean(force);
    if (enabled) this.names.add(name);
    else this.names.delete(name);
    return enabled;
  }

  contains(name) {
    return this.names.has(name);
  }
}

class FakeElement {
  constructor(id, classes) {
    this.id = id || "";
    this.value = "";
    this.textContent = "";
    this.disabled = false;
    this.checked = false;
    this.dataset = {};
    this.children = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.classList = new FakeClassList(classes);
    this.open = false;
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  dispatch(type) {
    if (type === "click" && this.disabled) return;
    const event = { currentTarget: this, preventDefault() {} };
    for (const listener of this.listeners.get(type) || []) listener(event);
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name.startsWith("data-")) {
      const key = name
        .slice(5)
        .replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
      this.dataset[key] = String(value);
    }
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  get href() {
    return this.attributes.get("href") || "";
  }

  set href(value) {
    this.attributes.set("href", String(value));
  }

  get src() {
    return this.attributes.get("src") || "";
  }

  set src(value) {
    this.attributes.set("src", String(value));
  }

  appendChild(child) {
    this.children.push(child);
    return child;
  }

  append(...children) {
    this.children.push(...children);
  }

  replaceChildren(...children) {
    this.children = children;
  }

  querySelectorAll(selector) {
    const matches = [];
    const visit = (element) => {
      if (
        selector === "input[data-provider-index]" &&
        element.type === "checkbox" &&
        Object.hasOwn(element.dataset, "providerIndex")
      ) {
        matches.push(element);
      }
      if (
        selector === "input[data-stremio-profile-index]" &&
        element.type === "radio" &&
        Object.hasOwn(element.dataset, "stremioProfileIndex")
      ) {
        matches.push(element);
      }
      for (const child of element.children || []) visit(child);
    };
    for (const child of this.children) visit(child);
    return matches;
  }

  focus() {}
  select() {}
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
}

function createConfigureDocument(bootstrap) {
  const html = fs.readFileSync(publicPath("configure.html"), "utf8");
  const elements = new Map();
  const submittedForms = [];
  for (const match of html.matchAll(/<[^>]+\bid="([^"]+)"[^>]*>/g)) {
    const markup = match[0];
    const classes = /\bclass="([^"]*)"/.exec(markup);
    const element = new FakeElement(
      match[1],
      classes ? classes[1].split(/\s+/).filter(Boolean) : []
    );
    element.disabled = /\sdisabled(?:\s|>|=)/.test(markup);
    element.checked = /\schecked(?:\s|>|=)/.test(markup);
    const copy = /\bdata-copy="([^"]+)"/.exec(markup);
    if (copy) element.dataset.copy = copy[1];
    if (/\bdata-management-action(?:\s|>|=)/.test(markup)) {
      element.setAttribute("data-management-action", "");
    }
    elements.set(element.id, element);
  }
  elements.get("jumpgate-bootstrap").textContent = JSON.stringify(bootstrap);

  const body = new FakeElement("document-body");
  const document = {
    body,
    getElementById(id) {
      return elements.get(id) || null;
    },
    createElement(tagName) {
      const element = new FakeElement();
      element.tagName = String(tagName || "").toUpperCase();
      if (element.tagName === "FORM") {
        element.submit = () => submittedForms.push(element);
      }
      return element;
    },
    querySelectorAll(selector) {
      if (selector === "[data-copy]") {
        return [...elements.values()].filter((element) => Object.hasOwn(element.dataset, "copy"));
      }
      if (selector === "[data-management-action]") {
        return [...elements.values()].filter((element) =>
          element.attributes.has("data-management-action")
        );
      }
      return [];
    },
    execCommand() {
      return true;
    },
  };
  return { document, elements, submittedForms };
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
  };
}

function managementAuthorityOptions(csrf) {
  const authority = Object.freeze({ epoch: 1, csrf });
  return {
    authority,
    getAuthority: () => authority,
    isAuthorityCurrent: (candidate) => candidate === authority,
  };
}

async function waitFor(predicate, message) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.fail(message || "condition was not reached");
}

function deferredResponse() {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });
  let signal = null;
  let aborted = false;
  return {
    wait(requestSignal) {
      signal = requestSignal || null;
      if (signal) {
        aborted = signal.aborted;
        signal.addEventListener("abort", () => {
          aborted = true;
        }, { once: true });
      }
      return promise;
    },
    respond(status, body) {
      resolve(jsonResponse(status, body));
    },
    get signal() {
      return signal;
    },
    get aborted() {
      return aborted;
    },
  };
}

function elementText(element) {
  return [element.textContent, ...(element.children || []).map(elementText)].join(" ").trim();
}

function createRaceHarness(route, stremioAccountClient, managementTraktConnect = "form-v2") {
  const { document, elements, submittedForms } = createConfigureDocument({
    initial: { config: "config-safe", name: "Race profile" },
    ...(managementTraktConnect === null ? {} : { managementTraktConnect }),
  });
  let storedPairing = null;
  let pairingCount = 0;
  let deviceCallCount = 0;
  const providerCalls = [];
  const fetchCalls = [];
  const alerts = [];
  const redirects = [];
  const browser = {
    document,
    location: {
      origin: "https://bridge.example",
      pathname: "/configure",
      search: "",
      hash: "",
      assign(target) {
        redirects.push(target);
      },
    },
    history: { replaceState() {} },
    navigator: {},
    crypto: {
      getRandomValues(bytes) {
        bytes.fill(0x52);
        return bytes;
      },
    },
    btoa(value) {
      return Buffer.from(value, "binary").toString("base64");
    },
    sessionStorage: {
      getItem() {
        return storedPairing;
      },
      setItem(_key, value) {
        storedPairing = value;
      },
      removeItem() {
        storedPairing = null;
      },
    },
    alert(message) {
      alerts.push(message);
    },
    confirm() {
      return true;
    },
    JumpgateStremioAccount: stremioAccountClient
      ? { createStremioAccountClient: () => stremioAccountClient }
      : undefined,
    async fetch(url, options) {
      const request = options || {};
      const method = request.method || "GET";
      fetchCalls.push(`${method} ${url}`);
      if (url === "/pair/activate") {
        pairingCount += 1;
        return jsonResponse(200, {
          ok: true,
          config: "config-safe",
          name: `Session ${pairingCount}`,
          managementCsrf: `csrf-${pairingCount}`,
          bridgeBaseUrl: "https://bridge.example/_c/config-safe",
          manifestUrl: "https://bridge.example/config-safe/manifest.json",
          installUrl: "stremio://bridge.example/config-safe/manifest.json",
        });
      }
      if (url === "/api/profile/devices") deviceCallCount += 1;
      if (url.startsWith("/api/profile/providers") || url === "/api/profile/backups") {
        providerCalls.push(`${method} ${url}`);
      }
      const routed = route
        ? route({ url, method, request, deviceCallCount, pairingCount, providerCalls })
        : undefined;
      if (routed !== undefined) return routed;
      if (url === "/api/profile/devices") {
        return jsonResponse(200, { ok: true, devices: [], traktLinked: false });
      }
      if (url === "/api/profile/providers/preview") {
        return jsonResponse(200, {
          ok: true,
          providers: [{ manifestId: "selected-provider", name: "Selected", gatewayEligible: true }],
        });
      }
      if (url === "/api/profile/providers" && method === "GET") {
        return jsonResponse(200, { ok: true, revision: 4, providers: [] });
      }
      if (url === "/api/profile/backups") {
        return jsonResponse(200, { ok: true, backup: { id: "backup-safe" } });
      }
      if (url === "/api/profile/providers" && method === "PUT") {
        return jsonResponse(200, { ok: true, count: 1, revision: 5 });
      }
      throw new Error(`unexpected request ${method} ${url}`);
    },
  };

  client.mount(browser);
  return {
    alerts,
    elements,
    fetchCalls,
    providerCalls,
    redirects,
    submittedForms,
    get deviceCallCount() {
      return deviceCallCount;
    },
    async pair() {
      const expected = pairingCount + 1;
      elements.get("pairCode").value = "ABCD-EFGH";
      elements.get("pairBtn").dispatch("click");
      await waitFor(
        () => elements.get("pairStatus").textContent.includes(`Session ${expected}`),
        `pairing session ${expected} did not complete`
      );
    },
    startManualImport() {
      elements.get("manualDescriptors").value = JSON.stringify([
        descriptor("selected-provider", ["stream"]),
      ]);
      elements.get("previewManualBtn").dispatch("click");
    },
  };
}

async function mountPairedProviderHarness(expiry) {
  const { document, elements } = createConfigureDocument({
    initial: { config: "config-safe", name: "Regression profile" },
  });
  const providerCalls = [];
  let expirySignal = null;
  let storedPairing = null;
  const selected = descriptor("selected-provider", ["stream"]);

  const browser = {
    document,
    location: {
      origin: "https://bridge.example",
      pathname: "/configure",
      search: "",
      hash: "",
      assign() {},
    },
    history: { replaceState() {} },
    navigator: {},
    crypto: {
      getRandomValues(bytes) {
        bytes.fill(0x41);
        return bytes;
      },
    },
    btoa(value) {
      return Buffer.from(value, "binary").toString("base64");
    },
    sessionStorage: {
      getItem() {
        return storedPairing;
      },
      setItem(_key, value) {
        storedPairing = value;
      },
      removeItem() {
        storedPairing = null;
      },
    },
    alert() {},
    confirm() {
      return true;
    },
    async fetch(url, options) {
      const request = options || {};
      const method = request.method || "GET";
      if (url === "/pair/activate") {
        return jsonResponse(200, {
          ok: true,
          config: "config-safe",
          name: "Regression profile",
          managementCsrf: "csrf-live",
          bridgeBaseUrl: "https://bridge.example/_c/config-safe",
          manifestUrl: "https://bridge.example/config-safe/manifest.json",
          installUrl: "stremio://bridge.example/config-safe/manifest.json",
        });
      }
      if (url === "/api/profile/devices") {
        return jsonResponse(200, { ok: true, devices: [], traktLinked: false });
      }
      if (url.startsWith("/api/profile/providers") || url === "/api/profile/backups") {
        providerCalls.push(`${method} ${url}`);
        if (url === expiry.url && method === expiry.method) {
          expirySignal = request.signal;
          return jsonResponse(expiry.status, { ok: false, error: expiry.error });
        }
      }
      if (url === "/api/profile/providers/preview") {
        return jsonResponse(200, {
          ok: true,
          providers: [{ manifestId: "selected-provider", name: "Selected", gatewayEligible: true }],
        });
      }
      if (url === "/api/profile/providers" && method === "GET") {
        return jsonResponse(200, { ok: true, revision: 4, providers: [] });
      }
      if (url === "/api/profile/backups") {
        return jsonResponse(200, { ok: true, backup: { id: "backup-safe" } });
      }
      if (url === "/api/profile/providers" && method === "PUT") {
        return jsonResponse(200, { ok: true, count: 1, revision: 5 });
      }
      throw new Error(`unexpected request ${method} ${url}`);
    },
  };

  client.mount(browser);
  elements.get("pairCode").value = "ABCD-EFGH";
  elements.get("pairBtn").dispatch("click");
  await waitFor(
    () => elements.get("previewManualBtn").disabled === false,
    "pairing did not enable provider actions"
  );
  elements.get("manualDescriptors").value = JSON.stringify([selected]);
  elements.get("previewManualBtn").dispatch("click");
  if (expiry.url !== "/api/profile/providers/preview") {
    await waitFor(
      () => !elements.get("providerPreview").classList.contains("hidden"),
      "provider preview did not open"
    );
    elements.get("confirmProvidersBtn").dispatch("click");
  }
  await waitFor(
    () => /Management authorization expired/.test(elements.get("pairStatus").textContent),
    "management expiry transition did not render"
  );
  return { elements, providerCalls, expirySignal };
}

test("resource discovery keeps stream and subtitle descriptors and excludes Jumpgate", () => {
  const stream = descriptor("streamer", ["stream"]);
  const subtitles = descriptor("subber", [{ name: "subtitles", types: ["movie"] }]);
  const catalog = descriptor("catalog", ["catalog"]);
  const jumpgate = descriptor("com.jumpgate.bridge", ["stream", "subtitles"]);

  assert.deepEqual(
    client.resourceNames({
      manifest: {
        resources: ["stream", { name: "subtitles", types: ["movie"] }, { name: "stream" }, null],
      },
    }),
    ["stream", "subtitles"]
  );
  assert.deepEqual(client.gatewayCandidates([catalog, stream, jumpgate, subtitles]), [stream, subtitles]);
});

test("unsupported transport previews stay visible but cannot be selected", () => {
  const unsupported = descriptor(
    "unsupported",
    ["stream"],
    "https://provider.example/not-manifest"
  );

  assert.deepEqual(client.gatewayCandidates([unsupported]), [unsupported]);
  assert.deepEqual(
    client.defaultProviderSelection([
      { gatewayEligible: false, unsupportedTransport: true },
      { gatewayEligible: true, unsupportedTransport: false },
      { gatewayEligible: "true", unsupportedTransport: false },
    ]),
    [false, true, false]
  );
  assert.deepEqual(
    client.providerSelectionModel(
      [
        { gatewayEligible: false },
        { gatewayEligible: true },
        { gatewayEligible: true },
      ],
      [true, false, true]
    ),
    [
      { checked: false, enabled: false },
      { checked: false, enabled: true },
      { checked: true, enabled: true },
    ]
  );

  const configureSource = fs.readFileSync(publicPath("configure.js"), "utf8");
  assert.match(configureSource, /checkbox\.disabled = !selectionModel\[index\]\.enabled/);
  assert.match(configureSource, /if \(preview\.unsupportedTransport\) names\.push\("unsupported transport"\)/);
});

test("private install exposure requires the complete paired provider state", () => {
  const complete = {
    hasConfig: true,
    paired: true,
    providersReady: true,
    installUrl: "stremio://jumpgate.example/i/private/manifest.json",
  };
  assert.equal(client.canExposePrivateInstall(complete), true);
  for (const field of ["hasConfig", "paired", "providersReady", "installUrl"]) {
    assert.equal(client.canExposePrivateInstall({ ...complete, [field]: field === "installUrl" ? "" : false }), false);
  }
});

test("workspace footer reports the actual gated setup state", () => {
  assert.deepEqual(client.workspaceStatus({}), {
    state: "profile",
    label: "Profile required",
    text: "Generate a private playback profile to begin.",
  });
  assert.equal(client.workspaceStatus({ hasConfig: true }).state, "pair");
  assert.equal(client.workspaceStatus({ hasConfig: true, paired: true }).state, "providers");
  assert.equal(
    client.workspaceStatus({ hasConfig: true, paired: true, providersReady: true }).state,
    "ready"
  );
  assert.equal(
    client.workspaceStatus({
      hasConfig: true,
      paired: true,
      providersReady: true,
      installPromptOpened: true,
    }).state,
    "opened"
  );
});

test("manual parsing accepts descriptor shapes but rejects credentials", () => {
  const addon = descriptor("manual", ["stream"]);
  assert.deepEqual(client.parseManualCollection(JSON.stringify([addon])), [addon]);
  assert.deepEqual(client.parseManualCollection(JSON.stringify({ addons: [addon] })), [addon]);
  assert.throws(() => client.parseManualCollection("{"), /invalid/);
  assert.throws(
    () => client.parseManualCollection(JSON.stringify({ authKey: "secret", addons: [] })),
    /account key/
  );
  assert.throws(
    () => client.parseManualCollection(JSON.stringify({ auth_key: "secret", addons: [] })),
    /account key/
  );
});

test("operation mutex and one-shot settlement keep one explicit owner", async () => {
  const mutex = client.createOperationMutex();
  const stremio = mutex.acquire("stremio");
  assert.ok(stremio);
  assert.equal(mutex.acquire("manual"), null);

  const events = [];
  const result = new Promise((resolve, reject) => {
    const settlement = client.createOneShotSettlement(
      (value) => {
        events.push("resolve");
        resolve(value);
      },
      reject,
      () => events.push("settled")
    );
    assert.equal(settlement.resolve("confirmed"), true);
    assert.equal(settlement.reject(new Error("late cancel")), false);
  });
  assert.equal(await result, "confirmed");
  assert.deepEqual(events, ["settled", "resolve"]);
  assert.equal(stremio.release(), true);
  assert.ok(mutex.acquire("manual"));
});

for (const expiry of [
  {
    name: "preview",
    method: "POST",
    url: "/api/profile/providers/preview",
    status: 401,
    error: "management_auth_required",
    expectedCalls: ["POST /api/profile/providers/preview"],
  },
  {
    name: "backup",
    method: "POST",
    url: "/api/profile/backups",
    status: 401,
    error: "management_auth_required",
    expectedCalls: [
      "POST /api/profile/providers/preview",
      "GET /api/profile/providers",
      "POST /api/profile/backups",
    ],
  },
  {
    name: "provider PUT",
    method: "PUT",
    url: "/api/profile/providers",
    status: 401,
    error: "management_auth_required",
    expectedCalls: [
      "POST /api/profile/providers/preview",
      "GET /api/profile/providers",
      "POST /api/profile/backups",
      "PUT /api/profile/providers",
    ],
  },
]) {
  test(`management expiry during ${expiry.name} aborts and requires re-pairing`, async () => {
    const { elements, providerCalls, expirySignal } = await mountPairedProviderHarness(expiry);

    assert.deepEqual(providerCalls, expiry.expectedCalls);
    assert.equal(expirySignal.aborted, true);
    assert.equal(elements.get("pairCode").value, "");
    assert.equal(elements.get("previewManualBtn").disabled, true);
    assert.equal(elements.get("connectStremioBtn").disabled, true);
    assert.equal(elements.get("installConfiguredBtn").disabled, true);
    assert.equal(elements.get("workspaceStatus").dataset.state, "pair");
    assert.equal(elements.get("profileManagement").classList.contains("hidden"), true);
    assert.equal(elements.get("providerPreview").classList.contains("hidden"), true);
    assert.match(elements.get("stremioStatus").textContent, /Generate a new pairing code/);

    elements.get("previewManualBtn").dispatch("click");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(providerCalls, expiry.expectedCalls);
  });
}

test("a stale 401 after re-pair cannot clear the newer authority or UI", async () => {
  const oldDevices = deferredResponse();
  const harness = createRaceHarness(({ url, request, deviceCallCount }) => {
    if (url === "/api/profile/devices" && deviceCallCount === 1) {
      return oldDevices.wait(request.signal);
    }
    if (url === "/api/profile/devices" && deviceCallCount === 2) {
      return jsonResponse(200, {
        ok: true,
        devices: [{ deviceId: "device_new", displayName: "New session device", current: true }],
        traktLinked: false,
      });
    }
    return undefined;
  });

  await harness.pair();
  await waitFor(() => oldDevices.signal !== null, "old device refresh did not start");
  await harness.pair();
  await waitFor(
    () => harness.elements.get("managementStatus").textContent === "Paired-profile state refreshed.",
    "new authority refresh did not finish"
  );
  assert.equal(oldDevices.aborted, true);

  oldDevices.respond(401, { ok: false, error: "management_auth_required" });
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.match(harness.elements.get("pairStatus").textContent, /Paired with Session 2/);
  assert.doesNotMatch(harness.elements.get("pairStatus").textContent, /expired/i);
  assert.equal(harness.elements.get("previewManualBtn").disabled, false);
  assert.equal(harness.elements.get("profileManagement").classList.contains("hidden"), false);
  assert.match(elementText(harness.elements.get("deviceList")), /New session device/);
  assert.equal(
    harness.elements.get("managementStatus").textContent,
    "Paired-profile state refreshed."
  );
});

const managementRaceActions = [
  {
    name: "managed Trakt disconnect",
    method: "DELETE",
    url: "/api/profile/trakt",
    successStatus: 200,
    successBody: { ok: true },
    start(harness) {
      harness.elements.get("disconnectTraktBtn").dispatch("click");
    },
  },
  {
    name: "device revocation",
    method: "DELETE",
    url: "/api/profile/devices/device_race",
    successStatus: 200,
    successBody: { ok: true },
    start(harness) {
      const row = harness.elements.get("deviceList").children[0];
      assert.ok(row, "paired device row was not rendered");
      row.children[1].dispatch("click");
    },
  },
  {
    name: "history clearing",
    method: "DELETE",
    url: "/api/profile/history",
    successStatus: 200,
    successBody: { ok: true },
    start(harness) {
      harness.elements.get("clearHistoryBtn").dispatch("click");
    },
  },
  {
    name: "profile deletion",
    method: "DELETE",
    url: "/api/profile",
    successStatus: 202,
    successBody: { ok: true, status: "pending" },
    start(harness) {
      harness.elements.get("openDeleteProfileBtn").dispatch("click");
      const confirmation = harness.elements.get("deleteProfileConfirmation");
      confirmation.value = "DELETE PROFILE";
      confirmation.dispatch("input");
      harness.elements.get("deleteProfileForm").dispatch("submit");
    },
  },
];

for (const completion of [
  {
    name: "late success",
    response(action) {
      return [action.successStatus, action.successBody];
    },
  },
  {
    name: "stale 403 profile-unavailable error",
    response() {
      return [403, { ok: false, error: "profile_unavailable" }];
    },
  },
]) {
  for (const action of managementRaceActions) {
    test(`${completion.name} from old ${action.name} cannot affect a re-paired authority`, async () => {
      const pending = deferredResponse();
      let actionStarted = false;
      const harness = createRaceHarness(({ url, method, request, pairingCount }) => {
        if (url === "/api/profile/devices" && method === "GET") {
          return jsonResponse(200, {
            ok: true,
            devices: [
              {
                deviceId: "device_race",
                displayName: `Session ${pairingCount} device`,
                current: true,
              },
            ],
            traktLinked: true,
          });
        }
        if (url === action.url && method === action.method) {
          actionStarted = true;
          return pending.wait(request.signal);
        }
        return undefined;
      });

      await harness.pair();
      await waitFor(
        () =>
          harness.elements.get("refreshDevicesBtn").disabled === false &&
          /Session 1 device/.test(elementText(harness.elements.get("deviceList"))),
        "first authority management state did not settle"
      );
      action.start(harness);
      await waitFor(() => actionStarted, `${action.name} did not start`);

      await harness.pair();
      await waitFor(
        () =>
          harness.elements.get("managementStatus").textContent ===
            "Paired-profile state refreshed." &&
          /Session 2 device/.test(elementText(harness.elements.get("deviceList"))),
        "re-paired authority management state did not settle"
      );

      const [status, body] = completion.response(action);
      pending.respond(status, body);
      await new Promise((resolve) => setTimeout(resolve, 0));

      assert.deepEqual(harness.redirects, []);
      assert.deepEqual(harness.alerts, []);
      assert.equal(harness.deviceCallCount, 2);
      assert.match(harness.elements.get("pairStatus").textContent, /Paired with Session 2/);
      assert.equal(
        harness.elements.get("managementStatus").textContent,
        "Paired-profile state refreshed."
      );
      assert.match(elementText(harness.elements.get("deviceList")), /Session 2 device/);
      assert.equal(harness.elements.get("profileManagement").classList.contains("hidden"), false);
      assert.equal(harness.elements.get("deleteProfileDialog").open, false);
      assert.equal(harness.elements.get("deleteProfileConfirmation").value, "");
      assert.equal(harness.elements.get("deleteProfileConfirmation").disabled, false);
      assert.equal(harness.elements.get("confirmDeleteProfileBtn").disabled, true);
    });
  }
}

for (const action of managementRaceActions) {
  test(`expiry while old ${action.name} is pending suppresses its late success`, async () => {
    const pending = deferredResponse();
    let actionStarted = false;
    const harness = createRaceHarness(({ url, method, request }) => {
      if (url === "/api/profile/devices" && method === "GET") {
        return jsonResponse(200, {
          ok: true,
          devices: [
            { deviceId: "device_race", displayName: "Expiring device", current: true },
          ],
          traktLinked: true,
        });
      }
      if (url === "/api/profile/providers/preview" && method === "POST") {
        return jsonResponse(401, { ok: false, error: "management_auth_required" });
      }
      if (url === action.url && method === action.method) {
        actionStarted = true;
        return pending.wait(request.signal);
      }
      return undefined;
    });

    await harness.pair();
    await waitFor(
      () => harness.elements.get("refreshDevicesBtn").disabled === false,
      "profile management did not become available"
    );
    action.start(harness);
    await waitFor(() => actionStarted, `${action.name} did not start`);
    harness.startManualImport();
    await waitFor(
      () => /Management authorization expired/.test(harness.elements.get("pairStatus").textContent),
      "concurrent expiry did not invalidate management authority"
    );

    pending.respond(action.successStatus, action.successBody);
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.deepEqual(harness.redirects, []);
    assert.deepEqual(harness.alerts, []);
    assert.equal(harness.elements.get("profileManagement").classList.contains("hidden"), true);
    assert.equal(harness.elements.get("deleteProfileDialog").open, false);
    assert.equal(harness.elements.get("deleteProfileConfirmation").value, "");
    assert.equal(harness.elements.get("deleteProfileConfirmation").disabled, false);
    assert.equal(harness.elements.get("confirmDeleteProfileBtn").disabled, true);
    assert.match(harness.elements.get("managementStatus").textContent, /authorization expired/i);
    assert.doesNotMatch(elementText(harness.elements.get("deviceList")), /Expiring device/);
  });
}

test("current profile_unavailable invalidation closes and resets a pending delete dialog", async () => {
  const pendingDelete = deferredResponse();
  let deleteStarted = false;
  const harness = createRaceHarness(({ url, method, request }) => {
    if (url === "/api/profile" && method === "DELETE") {
      deleteStarted = true;
      return pendingDelete.wait(request.signal);
    }
    return undefined;
  });

  await harness.pair();
  await waitFor(
    () => harness.elements.get("openDeleteProfileBtn").disabled === false,
    "profile management did not become available"
  );
  harness.elements.get("openDeleteProfileBtn").dispatch("click");
  const confirmation = harness.elements.get("deleteProfileConfirmation");
  confirmation.value = "DELETE PROFILE";
  confirmation.dispatch("input");
  harness.elements.get("deleteProfileForm").dispatch("submit");
  await waitFor(() => deleteStarted, "profile deletion did not start");
  assert.equal(harness.elements.get("deleteProfileDialog").open, true);
  assert.equal(confirmation.disabled, true);
  assert.equal(harness.elements.get("confirmDeleteProfileBtn").textContent, "Deletion requested...");

  pendingDelete.respond(403, { ok: false, error: "profile_unavailable" });
  await waitFor(
    () => /Management authorization expired/.test(harness.elements.get("pairStatus").textContent),
    "profile_unavailable did not invalidate management authority"
  );

  assert.equal(harness.elements.get("deleteProfileDialog").open, false);
  assert.equal(confirmation.value, "");
  assert.equal(confirmation.disabled, false);
  assert.equal(harness.elements.get("confirmDeleteProfileBtn").disabled, true);
  assert.equal(
    harness.elements.get("confirmDeleteProfileBtn").textContent,
    "Delete profile permanently"
  );
  assert.equal(harness.elements.get("deleteDialogStatus").textContent, "");
  assert.equal(harness.elements.get("profileManagement").classList.contains("hidden"), true);
});

test("a delayed automatic device refresh cannot repopulate state after auth expiry", async () => {
  const oldDevices = deferredResponse();
  const harness = createRaceHarness(({ url, method, request, deviceCallCount }) => {
    if (url === "/api/profile/devices" && deviceCallCount === 1) {
      return oldDevices.wait(request.signal);
    }
    if (url === "/api/profile/providers/preview" && method === "POST") {
      return jsonResponse(401, { ok: false, error: "management_auth_required" });
    }
    return undefined;
  });

  await harness.pair();
  await waitFor(() => oldDevices.signal !== null, "automatic device refresh did not start");
  harness.startManualImport();
  await waitFor(
    () => /Management authorization expired/.test(harness.elements.get("pairStatus").textContent),
    "provider expiry did not invalidate authority"
  );
  assert.equal(oldDevices.aborted, true);

  oldDevices.respond(200, {
    ok: true,
    devices: [{ deviceId: "device_stale", displayName: "Stale device", current: true }],
    traktLinked: true,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.doesNotMatch(elementText(harness.elements.get("deviceList")), /Stale device/);
  assert.match(harness.elements.get("pairStatus").textContent, /Generate a new pairing code/);
  assert.match(harness.elements.get("managementStatus").textContent, /Management authorization expired/);
  assert.equal(harness.elements.get("profileManagement").classList.contains("hidden"), true);
  assert.equal(harness.elements.get("traktManagementState").textContent, "Connection status unavailable");
});

for (const delayed of [
  {
    name: "preview",
    method: "POST",
    url: "/api/profile/providers/preview",
    body: {
      ok: true,
      providers: [{ manifestId: "selected-provider", name: "Selected", gatewayEligible: true }],
    },
    expectedCalls: ["POST /api/profile/providers/preview"],
  },
  {
    name: "backup",
    method: "POST",
    url: "/api/profile/backups",
    body: { ok: true, backup: { id: "backup-late" } },
    expectedCalls: [
      "POST /api/profile/providers/preview",
      "GET /api/profile/providers",
      "POST /api/profile/backups",
    ],
  },
  {
    name: "PUT",
    method: "PUT",
    url: "/api/profile/providers",
    body: { ok: true, count: 1, revision: 5 },
    expectedCalls: [
      "POST /api/profile/providers/preview",
      "GET /api/profile/providers",
      "POST /api/profile/backups",
      "PUT /api/profile/providers",
    ],
  },
]) {
  test(`delayed ${delayed.name} completion cannot advance state after invalidation`, async () => {
    const lateProviderResponse = deferredResponse();
    const harness = createRaceHarness(({ url, method, request, deviceCallCount }) => {
      if (url === "/api/profile/devices" && deviceCallCount === 2) {
        return jsonResponse(401, { ok: false, error: "management_auth_required" });
      }
      if (url === delayed.url && method === delayed.method) {
        return lateProviderResponse.wait(request.signal);
      }
      return undefined;
    });

    await harness.pair();
    await waitFor(
      () => harness.elements.get("refreshDevicesBtn").disabled === false,
      "automatic management refresh did not settle"
    );
    harness.startManualImport();
    if (delayed.name !== "preview") {
      await waitFor(
        () => !harness.elements.get("providerPreview").classList.contains("hidden"),
        "provider preview did not open"
      );
      harness.elements.get("confirmProvidersBtn").dispatch("click");
    }
    await waitFor(() => lateProviderResponse.signal !== null, `${delayed.name} request did not start`);

    harness.elements.get("refreshDevicesBtn").dispatch("click");
    await waitFor(
      () => /Management authorization expired/.test(harness.elements.get("pairStatus").textContent),
      "management refresh did not invalidate authority"
    );
    assert.equal(lateProviderResponse.aborted, true);

    lateProviderResponse.respond(200, delayed.body);
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.deepEqual(harness.providerCalls, delayed.expectedCalls);
    assert.equal(harness.elements.get("workspaceStatus").dataset.state, "pair");
    assert.equal(harness.elements.get("installConfiguredBtn").disabled, true);
    assert.equal(harness.elements.get("providerPreview").classList.contains("hidden"), true);
    assert.doesNotMatch(harness.elements.get("stremioStatus").textContent, /Imported .*providers/i);
    assert.match(harness.elements.get("stremioStatus").textContent, /Management authorization expired/);
  });
}

test("invalidation after persistSelection prevents manual import success rendering", async () => {
  const latePut = deferredResponse();
  let countReads = 0;
  let harness;
  harness = createRaceHarness(({ url, method, request, deviceCallCount }) => {
    if (url === "/api/profile/devices" && deviceCallCount === 2) {
      return jsonResponse(401, { ok: false, error: "management_auth_required" });
    }
    if (url === "/api/profile/providers" && method === "PUT") {
      return latePut.wait(request.signal);
    }
    return undefined;
  });

  await harness.pair();
  await waitFor(
    () => harness.elements.get("refreshDevicesBtn").disabled === false,
    "automatic management refresh did not settle"
  );
  harness.startManualImport();
  await waitFor(
    () => !harness.elements.get("providerPreview").classList.contains("hidden"),
    "provider preview did not open"
  );
  harness.elements.get("confirmProvidersBtn").dispatch("click");
  await waitFor(() => latePut.signal !== null, "provider PUT did not start");

  const imported = {
    ok: true,
    revision: 5,
    get count() {
      countReads += 1;
      if (countReads === 3) harness.elements.get("refreshDevicesBtn").dispatch("click");
      return 1;
    },
  };
  latePut.respond(200, imported);
  await waitFor(
    () => /Management authorization expired/.test(harness.elements.get("pairStatus").textContent),
    "post-persist invalidation did not run"
  );
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(countReads, 3);
  assert.equal(harness.elements.get("workspaceStatus").dataset.state, "pair");
  assert.equal(harness.elements.get("installConfiguredBtn").disabled, true);
  assert.doesNotMatch(harness.elements.get("stremioStatus").textContent, /Imported .*providers/i);
  assert.match(harness.elements.get("stremioStatus").textContent, /Management authorization expired/);
});

test("re-pair synchronously clears stalled approval material and ignores late approval", async () => {
  const expiryMessage =
    "Management authorization expired. Generate a new pairing code in Jumpgate Manager, enter it here, and pair again before changing providers.";
  let resolveCollection;
  let approvalSignal = null;
  const collection = new Promise((resolve) => {
    resolveCollection = resolve;
  });
  const accountClient = {
    async createLinkSession({ signal }) {
      approvalSignal = signal;
      return {
        code: "APPROVE-ME",
        link: "https://stremio.example/approve",
        qrcode: "data:image/png;base64,cXJjb2Rl",
        expiresAt: Date.now() + 60_000,
        readAddonCollection({ onApproved }) {
          return collection.then((value) => {
            onApproved();
            return value;
          });
        },
      };
    },
  };
  const harness = createRaceHarness(({ url, deviceCallCount }) => {
    if (url === "/api/profile/devices" && deviceCallCount === 3) {
      return jsonResponse(401, { ok: false, error: "management_auth_required" });
    }
    return undefined;
  }, accountClient);

  await harness.pair();
  harness.elements.get("connectStremioBtn").dispatch("click");
  await waitFor(
    () => harness.elements.get("stremioCode").textContent === "APPROVE-ME",
    "approval material was not rendered"
  );
  assert.equal(harness.elements.get("stremioLink").classList.contains("hidden"), false);
  assert.ok(harness.elements.get("stremioQr").src);
  assert.ok(harness.elements.get("stremioApprovalLink").href);

  await harness.pair();
  assert.equal(approvalSignal.aborted, true);
  assert.equal(harness.elements.get("stremioCode").textContent, "");
  assert.equal(harness.elements.get("stremioQr").src, "");
  assert.equal(harness.elements.get("stremioApprovalLink").href, "");
  assert.equal(harness.elements.get("stremioLink").classList.contains("hidden"), true);
  assert.equal(harness.elements.get("providerPreview").classList.contains("hidden"), true);
  assert.equal(harness.elements.get("cancelStremioBtn").classList.contains("hidden"), true);
  assert.equal(harness.elements.get("stremioStatus").textContent, "");

  await waitFor(
    () => harness.deviceCallCount >= 2 && harness.elements.get("refreshDevicesBtn").disabled === false,
    "new authority refresh did not settle"
  );
  harness.elements.get("refreshDevicesBtn").dispatch("click");
  await waitFor(
    () => harness.elements.get("stremioStatus").textContent === expiryMessage,
    "new authority expiry did not replace provider status"
  );
  assert.equal(harness.elements.get("pairStatus").textContent, expiryMessage);

  resolveCollection({ addons: [descriptor("late-provider", ["stream"])] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(harness.elements.get("stremioStatus").textContent, expiryMessage);
  assert.equal(harness.elements.get("pairStatus").textContent, expiryMessage);
  assert.equal(harness.elements.get("stremioCode").textContent, "");
  assert.equal(harness.elements.get("stremioQr").src, "");
  assert.equal(harness.elements.get("stremioApprovalLink").href, "");
  assert.equal(harness.elements.get("stremioStatus").textContent, expiryMessage);
});

test("non-management provider errors preserve active management authority", async () => {
  let authRequiredCalls = 0;
  const authority = managementAuthorityOptions("csrf-live");
  const request = client.createManagementProfileRequester({
    getAuthority: authority.getAuthority,
    isAuthorityCurrent: authority.isAuthorityCurrent,
    onAuthRequired() {
      authRequiredCalls += 1;
    },
    async fetch() {
      return jsonResponse(409, { ok: false, error: "provider_revision_conflict" });
    },
  });

  await assert.rejects(
    () => request("/api/profile/providers", { method: "PUT" }),
    (error) => error.code === "provider_revision_conflict" && error.status === 409
  );
  assert.equal(authRequiredCalls, 0);
});

test("provider requester treats only current exact 403 profile_unavailable as terminal", async () => {
  let authRequiredCalls = 0;
  const authority = managementAuthorityOptions("csrf-live");
  const request = client.createManagementProfileRequester({
    getAuthority: authority.getAuthority,
    isAuthorityCurrent: authority.isAuthorityCurrent,
    onAuthRequired() {
      authRequiredCalls += 1;
    },
    async fetch() {
      return jsonResponse(403, { ok: false, error: "profile_unavailable" });
    },
  });

  await assert.rejects(
    () => request("/api/profile/providers", { method: "GET" }),
    (error) => error.code === "management_auth_required" && error.status === 403
  );
  assert.equal(authRequiredCalls, 1);
});

test("provider requester suppresses stale exact 403 profile_unavailable invalidation", async () => {
  const authority = Object.freeze({ epoch: 1, csrf: "csrf-old" });
  let current = true;
  let authRequiredCalls = 0;
  const request = client.createManagementProfileRequester({
    getAuthority: () => authority,
    isAuthorityCurrent: (candidate) => current && candidate === authority,
    onAuthRequired() {
      authRequiredCalls += 1;
    },
    async fetch() {
      current = false;
      return jsonResponse(403, { ok: false, error: "profile_unavailable" });
    },
  });

  await assert.rejects(
    () => request("/api/profile/providers", { method: "GET" }),
    (error) => error.code === "stale_management_authority"
  );
  assert.equal(authRequiredCalls, 0);
});

for (const body of [
  { ok: false, error: "management_auth_required" },
  { ok: false, error: "unexpected_body" },
  {},
]) {
  test(`provider requester treats every 401 as terminal (${body.error || "no error"})`, async () => {
    let authRequiredCalls = 0;
    const authority = managementAuthorityOptions("csrf-live");
    const request = client.createManagementProfileRequester({
      getAuthority: authority.getAuthority,
      isAuthorityCurrent: authority.isAuthorityCurrent,
      onAuthRequired() {
        authRequiredCalls += 1;
      },
      async fetch() {
        return jsonResponse(401, body);
      },
    });

    await assert.rejects(
      () => request("/api/profile/providers", { method: "GET" }),
      (error) => error.code === "management_auth_required" && error.status === 401
    );
    assert.equal(authRequiredCalls, 1);
  });
}

for (const [status, body] of [
  [404, { ok: false, error: "profile_unavailable" }],
  [500, { ok: false, error: "profile_unavailable" }],
  [403, { ok: false, error: "management_auth_required" }],
  [403, { ok: false, error: "profile_unavailable_changed" }],
]) {
  test(`provider requester keeps ${status}/${body.error} nonterminal`, async () => {
    let authRequiredCalls = 0;
    const authority = managementAuthorityOptions("csrf-live");
    const request = client.createManagementProfileRequester({
      getAuthority: authority.getAuthority,
      isAuthorityCurrent: authority.isAuthorityCurrent,
      onAuthRequired() {
        authRequiredCalls += 1;
      },
      async fetch() {
        return jsonResponse(status, body);
      },
    });

    await assert.rejects(
      () => request("/api/profile/providers", { method: "GET" }),
      (error) => error.code === body.error && error.status === status
    );
    assert.equal(authRequiredCalls, 0);
  });
}

test("chunked previews preserve order and cap the default selection", async () => {
  const descriptors = Array.from({ length: 130 }, (_, index) => descriptor(`provider-${index}`, ["stream"]));
  const batches = [];
  const previews = await client.previewDescriptorBatches(descriptors, async (batch, offset) => {
    batches.push({ length: batch.length, offset });
    return batch.map((item) => ({ manifestId: item.manifest.id, gatewayEligible: true }));
  });

  assert.deepEqual(batches, [
    { length: 64, offset: 0 },
    { length: 64, offset: 64 },
    { length: 2, offset: 128 },
  ]);
  assert.equal(previews[129].manifestId, "provider-129");
  assert.equal(client.defaultProviderSelection(previews).filter(Boolean).length, 64);
  assert.throws(() => client.validateProviderSelection(descriptors.slice(0, 65)), /at most 64/);
});

test("approval countdown is explicitly local to this page", () => {
  const now = Date.UTC(2026, 6, 12, 12, 0, 0);
  assert.equal(
    client.localApprovalDeadlineMessage(now + 4 * 60 * 1000, now),
    "This page's local approval deadline: 4:00 remaining."
  );
  assert.equal(
    client.localApprovalDeadlineMessage(now, now),
    "This page's local approval deadline passed. Start a new read."
  );
});

test("pairing retry state uses 32 Web Crypto bytes and is durable before fetch", async () => {
  const events = [];
  let stored = null;
  const storage = {
    getItem() {
      events.push("get");
      return stored;
    },
    setItem(_key, value) {
      events.push("set");
      stored = value;
    },
    removeItem() {
      stored = null;
    },
  };
  let entropyLength = 0;
  const cryptoApi = {
    getRandomValues(bytes) {
      events.push("random");
      entropyLength = bytes.length;
      bytes.fill(0xa5);
      return bytes;
    },
  };
  const encode = (binary) => Buffer.from(binary, "binary").toString("base64");
  const attempt = client.preparePairingActivation(
    storage,
    cryptoApi,
    encode,
    { userCode: "ABCDEFGH", config: "private-config" },
    1000
  );
  const response = await client.requestPairingActivation(
    async (_url, options) => {
      events.push("fetch");
      return { options };
    },
    attempt,
    false
  );

  assert.equal(entropyLength, 32);
  assert.match(attempt.retryToken, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(Object.keys(JSON.parse(stored)).sort(), [
    "config",
    "retryToken",
    "submittedAt",
    "userCode",
    "v",
  ]);
  assert.ok(events.indexOf("set") < events.indexOf("fetch"));
  assert.ok(events.lastIndexOf("get") < events.indexOf("fetch"));
  assert.deepEqual(JSON.parse(response.options.body), {
    userCode: "ABCDEFGH",
    config: "private-config",
    activationRetryToken: attempt.retryToken,
  });
  assert.equal(stored.includes("management"), false);
});

test("pairing retries reuse one token and reload recovery omits the short code", async () => {
  let stored = null;
  const storage = {
    getItem() {
      return stored;
    },
    setItem(_key, value) {
      stored = value;
    },
    removeItem() {
      stored = null;
    },
  };
  let randomCalls = 0;
  const cryptoApi = {
    getRandomValues(bytes) {
      randomCalls += 1;
      bytes.fill(0x5c);
      return bytes;
    },
  };
  const encode = (binary) => Buffer.from(binary, "binary").toString("base64");
  const input = { userCode: "ABCDEFGH", config: "private-config" };
  const first = client.preparePairingActivation(storage, cryptoApi, encode, input, 1000);
  const uncertainRetry = client.preparePairingActivation(storage, cryptoApi, encode, input, 1001);
  const reloaded = client.readPairingRecovery(storage, 1002);
  const requests = [];
  await client.requestPairingActivation(
    async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return {};
    },
    reloaded,
    true
  );

  assert.equal(randomCalls, 1);
  assert.equal(uncertainRetry.retryToken, first.retryToken);
  assert.deepEqual(requests, [
    { config: "private-config", activationRetryToken: first.retryToken },
  ]);
  assert.equal(Object.hasOwn(requests[0], "userCode"), false);
});

test("pairing fails closed when entropy or session persistence is unavailable", () => {
  const encode = (binary) => Buffer.from(binary, "binary").toString("base64");
  const input = { userCode: "ABCDEFGH", config: "private-config" };
  assert.throws(
    () => client.preparePairingActivation({ getItem: () => null }, null, encode, input, 1000),
    /storage|randomness/i
  );
  assert.throws(
    () =>
      client.preparePairingActivation(
        {
          getItem: () => null,
          setItem() {
            throw new Error("quota");
          },
          removeItem() {},
        },
        { getRandomValues: (bytes) => bytes.fill(1) },
        encode,
        input,
        1000
      ),
    /cannot start.*storage/i
  );
});

test("Bridge import backs up the exact source before a revision-checked PUT", async () => {
  const sourceCollection = {
    addons: [descriptor("source", ["stream"])],
    lastModified: "2026-07-12T10:00:00Z",
  };
  const selected = [descriptor("selected", ["subtitles"])];
  const calls = [];

  const result = await client.runBridgeProviderImport({
    sourceCollection,
    descriptors: selected,
    async getCurrentProviders() {
      calls.push(["get"]);
      return { revision: 7, providers: [] };
    },
    async createBackup(collection) {
      calls.push(["backup", collection]);
      return { id: "backup_safe_1" };
    },
    async putProviders(descriptors, revision) {
      calls.push(["put", descriptors, revision]);
      return { count: descriptors.length, revision: revision + 1 };
    },
  });

  assert.deepEqual(calls, [
    ["get"],
    ["backup", sourceCollection.addons],
    ["put", selected, 7],
  ]);
  assert.deepEqual(result, {
    backup: { id: "backup_safe_1" },
    imported: { count: 1, revision: 8 },
  });
});

test("Bridge backup failure prevents provider PUT and requires no account recovery", async () => {
  let putCalls = 0;
  await assert.rejects(
    () =>
      client.runBridgeProviderImport({
        sourceCollection: { addons: [descriptor("source", ["stream"])] },
        descriptors: [descriptor("selected", ["stream"])],
        getCurrentProviders: async () => ({ revision: 3 }),
        createBackup: async () => ({}),
        putProviders: async () => {
          putCalls += 1;
        },
      }),
    (error) => error && error.code === "backup_failed"
  );
  assert.equal(putCalls, 0);
});

test("Bridge PUT failure stops after the backup without any recovery write", async () => {
  const calls = [];
  await assert.rejects(
    () =>
      client.runBridgeProviderImport({
        sourceCollection: { addons: [descriptor("source", ["stream"])] },
        descriptors: [descriptor("selected", ["stream"])],
        async getCurrentProviders() {
          calls.push("get");
          return { revision: 4 };
        },
        async createBackup() {
          calls.push("backup");
          return { id: "backup_safe_2" };
        },
        async putProviders() {
          calls.push("put");
          throw new Error("revision conflict");
        },
      }),
    /revision conflict/
  );
  assert.deepEqual(calls, ["get", "backup", "put"]);
});

test("provider setup unlocks install only after a confirmed usable import", async () => {
  const initial = { providersReady: false, installPromptOpened: true, retained: "yes" };
  const options = {
    sourceCollection: { addons: [descriptor("source", ["stream"])] },
    descriptors: [descriptor("selected", ["stream"])],
    getCurrentProviders: async () => ({ revision: 2 }),
    createBackup: async () => ({ id: "backup-safe" }),
    putProviders: async () => ({ count: 1, revision: 3 }),
  };
  const completed = await client.runProviderSetupTransition(initial, options);
  assert.deepEqual(completed.state, {
    providersReady: true,
    installPromptOpened: false,
    retained: "yes",
  });
  assert.deepEqual(initial, {
    providersReady: false,
    installPromptOpened: true,
    retained: "yes",
  });

  await assert.rejects(
    client.runProviderSetupTransition(initial, {
      ...options,
      putProviders: async () => {
        throw new Error("import failed");
      },
    }),
    /import failed/
  );
  assert.equal(initial.providersReady, false);
  await assert.rejects(
    client.runProviderSetupTransition(initial, {
      ...options,
      putProviders: async () => ({ count: 0, revision: 3 }),
    }),
    /did not confirm a usable provider import/
  );
  assert.equal(initial.providersReady, false);
});

test("paired-profile lifecycle client uses fixed methods, CSRF, and same-origin session requests", async () => {
  const calls = [];
  const responses = new Map([
    ["GET /api/profile/devices", { status: 200, body: { ok: true, devices: [], traktLinked: false } }],
    ["DELETE /api/profile/devices/device_safe_1", { status: 200, body: { ok: true } }],
    ["DELETE /api/profile/history", { status: 200, body: { ok: true } }],
    ["DELETE /api/profile/trakt", { status: 200, body: { ok: true } }],
    [
      "POST /api/profile/trakt/connect",
      { status: 200, body: { ok: true, url: "/api/profile/trakt/connect/continue" } },
    ],
    ["DELETE /api/profile", { status: 202, body: { ok: true, status: "pending" } }],
  ]);
  const authority = managementAuthorityOptions("csrf_private_value");
  const api = client.createProfileManagementApi({
    authority: authority.authority,
    isAuthorityCurrent: authority.isAuthorityCurrent,
    origin: "https://bridge.example",
    async fetch(url, options) {
      calls.push({ url, options });
      const fixture = responses.get(`${options.method} ${url}`);
      assert.ok(fixture, `unexpected request ${options.method} ${url}`);
      return {
        ok: fixture.status >= 200 && fixture.status < 300,
        status: fixture.status,
        async json() {
          return fixture.body;
        },
      };
    },
  });

  await api.getDevices();
  await api.revokeDevice("device_safe_1");
  await api.clearHistory();
  await api.disconnectTrakt();
  assert.equal(
    await api.connectTrakt(),
    "https://bridge.example/api/profile/trakt/connect/continue"
  );
  await api.deleteProfile();

  assert.deepEqual(
    calls.map((call) => [call.options.method, call.url]),
    [
      ["GET", "/api/profile/devices"],
      ["DELETE", "/api/profile/devices/device_safe_1"],
      ["DELETE", "/api/profile/history"],
      ["DELETE", "/api/profile/trakt"],
      ["POST", "/api/profile/trakt/connect"],
      ["DELETE", "/api/profile"],
    ]
  );
  for (const call of calls) {
    assert.equal(call.options.headers.get("X-Jumpgate-CSRF"), "csrf_private_value");
    assert.equal(call.options.credentials, "same-origin");
    assert.equal(call.options.cache, "no-store");
  }
});

test("profile management uses authority CSRF and rejects a mismatched duplicate", () => {
  const authority = managementAuthorityOptions("csrf-authority");
  assert.throws(
    () =>
      client.createProfileManagementApi({
        csrf: "csrf-mismatch",
        authority: authority.authority,
        isAuthorityCurrent: authority.isAuthorityCurrent,
        origin: "https://bridge.example",
        fetch: async () => jsonResponse(200, { ok: true }),
      }),
    /CSRF does not match authority/
  );
});

test("paired-device parsing exposes display metadata only and trusts only explicit current markers", () => {
  const parsed = client.parseManagedDevicesResponse({
    ok: true,
    traktLinked: true,
    devices: [
      {
        deviceId: "device_safe_2",
        displayName: "Living\u0000 Room TV",
        current: true,
        lastSeenAt: "2026-07-15T10:00:00.000Z",
        bearerToken: "must-not-render",
        capability: "must-not-render-either",
      },
      {
        id: "device_safe_3",
        displayName: "Bedroom",
        currentDevice: true,
        lastSeenAt: null,
      },
    ],
  });

  assert.deepEqual(parsed, {
    devices: [
      {
        id: "device_safe_2",
        displayName: "Living Room TV",
        current: true,
        lastSeenAt: "2026-07-15T10:00:00.000Z",
      },
      {
        id: "device_safe_3",
        displayName: "Bedroom",
        current: false,
        lastSeenAt: null,
      },
    ],
    traktLinked: true,
  });
  assert.equal(Object.hasOwn(parsed.devices[0], "bearerToken"), false);
  assert.equal(Object.hasOwn(parsed.devices[0], "capability"), false);
  assert.throws(
    () =>
      client.parseManagedDevicesResponse({
        ok: true,
        devices: [{ deviceId: "bad/id", displayName: "Invalid" }],
      }),
    /invalid paired device/
  );
  assert.throws(
    () =>
      client.parseManagedDevicesResponse({
        ok: true,
        devices: [{ deviceId: "device_safe_4", displayName: "TV", current: "true" }],
      }),
    /invalid current-device marker/
  );
});

test("management errors are sanitized", async () => {
  assert.equal(
    client.safeSameOriginRedirect("/continue", "https://bridge.example"),
    "https://bridge.example/continue"
  );
  assert.throws(
    () => client.safeSameOriginRedirect("https://attacker.example/steal", "https://bridge.example"),
    /unsafe Trakt connection route/
  );
  const authority = managementAuthorityOptions("csrf_value");
  const api = client.createProfileManagementApi({
    authority: authority.authority,
    isAuthorityCurrent: authority.isAuthorityCurrent,
    origin: "https://bridge.example",
    async fetch() {
      return {
        ok: false,
        status: 500,
        async json() {
          return { ok: false, error: "device_private_identifier_and_stack_trace" };
        },
      };
    },
  });
  await assert.rejects(
    () => api.clearHistory(),
    (error) =>
      error.message === "Jumpgate could not complete this profile action." &&
      !error.message.includes("device_private_identifier")
  );

  const synchronousDelete = client.createProfileManagementApi({
    authority: authority.authority,
    isAuthorityCurrent: authority.isAuthorityCurrent,
    origin: "https://bridge.example",
    async fetch() {
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true };
        },
      };
    },
  });
  await assert.rejects(
    () => synchronousDelete.deleteProfile(),
    /Jumpgate could not complete this profile action/
  );
});

test("profile management UI requires confirmations, disables pending actions, and clears private state", () => {
  const html = fs.readFileSync(publicPath("configure.html"), "utf8");
  const configureSource = fs.readFileSync(publicPath("configure.js"), "utf8");

  assert.match(html, /id="profileManagement"[^>]*hidden[^>]*aria-busy="false"/);
  assert.doesNotMatch(html, /<input[^>]+(?:profileId|profile_id)/i);
  assert.match(html, /revokes its Bridge bearer credential/i);
  assert.match(html, /does not revoke already-issued links or tokens/i);
  assert.match(html, /clearing history removes current Bridge history/i);
  assert.match(html, /future playback creates new entries/i);
  assert.match(html, /disconnecting Trakt does not delete history already stored by Trakt/i);
  assert.match(html, /Profile deletion is destructive and may finish asynchronously/i);
  assert.match(html, /id="deleteProfileDialog"[^>]*aria-labelledby="deleteDialogHeading"/);
  assert.match(html, /Type <strong>DELETE PROFILE<\/strong> to confirm/);
  assert.match(html, /id="confirmDeleteProfileBtn"[^>]*disabled/);
  assert.match(configureSource, /browser\.confirm\([\s\S]*?Bridge bearer credential/);
  assert.match(configureSource, /browser\.confirm\([\s\S]*?Future playback creates new entries/);
  assert.match(configureSource, /browser\.confirm\([\s\S]*?does not delete history already stored by Trakt/);
  assert.match(configureSource, /profileManagementBusy \|\| byId\("deleteProfileConfirmation"\)\.value !== PROFILE_DELETE_CONFIRMATION/);
  assert.match(configureSource, /button\.disabled = profileManagementBusy \|\| !profileManagementApi/);
  assert.match(configureSource, /setAttribute\("aria-busy", profileManagementBusy \? "true" : "false"\)/);
  assert.match(configureSource, /privateBridgeBaseUrl = "";[\s\S]*?privateInstallUrl = "";[\s\S]*?privateManifestUrl = "";/);
  assert.match(configureSource, /managementCsrf = "";[\s\S]*?profileManagementApi = null/);
  assert.match(configureSource, /bootstrap = \{\};[\s\S]*?bootstrapElement\.textContent = "\{\}"/);
  assert.doesNotMatch(configureSource, /skipTraktAcknowledge|skipTraktBtn/);
  assert.match(configureSource, /setHidden\(byId\("result"\), true\)/);
  assert.match(configureSource, /refreshSteps\(\);[\s\S]*?byId\("name"\)\.focus\(\)/);
  assert.doesNotMatch(configureSource, /console\s*\./);
});

test("profile creation precedes optional Trakt and does not open OAuth before pairing", async () => {
  let generatedRequest = null;
  const harness = createRaceHarness(({ url, method, request }) => {
    if (url !== "/configure/generate" || method !== "POST") return undefined;
    generatedRequest = JSON.parse(request.body);
    return jsonResponse(200, {
      config: "generated-config",
      name: "Living Room",
      traktLinked: false,
    });
  });

  assert.equal(harness.elements.get("connectTraktBtn").disabled, true);
  harness.elements.get("createProfileBtn").dispatch("click");
  await waitFor(() => Boolean(generatedRequest), "profile generation did not start");

  assert.equal(generatedRequest.name, "");
  assert.equal(harness.submittedForms.length, 0);
  assert.deepEqual(harness.redirects, []);
  assert.deepEqual(harness.alerts, []);
  assert.equal(harness.elements.get("pairStatus").textContent, "Pair Jumpgate, then connect Stremio providers.");
  assert.equal(harness.elements.get("connectTraktBtn").disabled, true);
});

for (const buttonId of ["connectTraktBtn"]) {
  test(`${buttonId} synchronously submits one fixed Trakt POST with the current CSRF`, async () => {
    const harness = createRaceHarness();
    await harness.pair();
    await harness.pair();
    await waitFor(
      () => harness.elements.get("refreshDevicesBtn").disabled === false,
      "profile management did not become available"
    );
    const fetchCount = harness.fetchCalls.length;

    harness.elements.get(buttonId).dispatch("click");

    assert.equal(harness.submittedForms.length, 1);
    const form = harness.submittedForms[0];
    assert.equal(form.attributes.get("method"), "post");
    assert.equal(form.attributes.get("action"), "/api/profile/trakt/connect");
    assert.equal(form.attributes.get("enctype"), "application/x-www-form-urlencoded");
    assert.equal(form.children.length, 1);
    assert.equal(form.children[0].attributes.get("type"), "hidden");
    assert.equal(form.children[0].attributes.get("name"), "csrf");
    assert.equal(form.children[0].value, "csrf-2");
    assert.equal(harness.fetchCalls.length, fetchCount);
    assert.deepEqual(harness.redirects, []);

    harness.elements.get(buttonId).dispatch("click");
    harness.elements.get(buttonId).dispatch("click");
    assert.equal(harness.submittedForms.length, 1);
    assert.equal(harness.fetchCalls.length, fetchCount);
    assert.deepEqual(harness.redirects, []);
  });
}

for (const [name, protocol] of [
  ["advertised ajax-v1", "ajax-v1"],
  ["an old page without a protocol marker", null],
]) {
  test(`${name} uses one authority-fenced cached-client Trakt request`, async () => {
    const pending = deferredResponse();
    let connectRequest = null;
    const harness = createRaceHarness(
      ({ url, method, request }) => {
        if (url !== "/api/profile/trakt/connect" || method !== "POST") return undefined;
        connectRequest = request;
        return pending.wait(request.signal);
      },
      undefined,
      protocol
    );
    await harness.pair();
    await harness.pair();
    await waitFor(
      () => harness.elements.get("refreshDevicesBtn").disabled === false,
      "profile management did not become available"
    );

    harness.elements.get("connectTraktBtn").dispatch("click");
    harness.elements.get("connectTraktBtn").dispatch("click");
    await waitFor(() => Boolean(connectRequest), "cached-client Trakt request did not start");
    assert.equal(
      harness.fetchCalls.filter((value) => value === "POST /api/profile/trakt/connect").length,
      1
    );
    assert.equal(connectRequest.headers.get("X-Jumpgate-CSRF"), "csrf-2");
    assert.equal(connectRequest.headers.has("Content-Type"), false);
    assert.equal(connectRequest.body, undefined);
    assert.equal(connectRequest.credentials, "same-origin");
    assert.equal(connectRequest.cache, "no-store");
    assert.equal(harness.submittedForms.length, 0);

    pending.respond(200, {
      ok: true,
      url: "/api/profile/trakt/connect/continue",
    });
    await waitFor(() => harness.redirects.length === 1, "cached-client redirect did not start");
    assert.deepEqual(harness.redirects, [
      "https://bridge.example/api/profile/trakt/connect/continue",
    ]);
  });
}

test("an unknown advertised Trakt protocol fails closed without a request or form", async () => {
  const harness = createRaceHarness(undefined, undefined, "future-v9");
  await harness.pair();
  await waitFor(
    () => harness.elements.get("refreshDevicesBtn").disabled === false,
    "profile management did not become available"
  );
  const fetchCount = harness.fetchCalls.length;
  harness.elements.get("connectTraktBtn").dispatch("click");
  await waitFor(() => harness.alerts.length === 1, "protocol mismatch was not shown");
  assert.match(harness.alerts[0], /disagree on the Trakt connection protocol/i);
  assert.equal(harness.fetchCalls.length, fetchCount);
  assert.equal(harness.submittedForms.length, 0);
  assert.deepEqual(harness.redirects, []);
});

test("a stale management authority cannot submit a Trakt form", () => {
  const { document, submittedForms } = createConfigureDocument({});
  const authority = Object.freeze({ epoch: 1, csrf: "csrf-stale" });
  let current = true;
  const createElement = document.createElement.bind(document);
  document.createElement = (tagName) => {
    const element = createElement(tagName);
    if (String(tagName).toLowerCase() === "input") current = false;
    return element;
  };
  const submitter = client.createManagementTraktSubmitter({
    document,
    isAuthorityCurrent: (candidate) => current && candidate === authority,
  });

  assert.equal(submitter.submit(authority), false);
  assert.equal(submittedForms.length, 0);
  assert.equal(document.body.children.length, 0);
});

test("owned production sources contain no Stremio mutation or rollback path", () => {
  const configureSource = fs.readFileSync(publicPath("configure.js"), "utf8");
  const accountSource = fs.readFileSync(publicPath("stremio-account-client.js"), "utf8");
  const productionSource = configureSource + "\n" + accountSource;

  assert.doesNotMatch(productionSource, /AddonCollectionSet|addonCollectionSet|setAddonCollection/i);
  assert.doesNotMatch(configureSource, /rollback|automatic recovery|markBackupRestored/i);
  assert.doesNotMatch(accountSource, /localStorage|sessionStorage|indexedDB|console\s*\./);
  assert.doesNotMatch(configureSource, /\.authKey|authKey\s*[:=]/);
  assert.equal((accountSource.match(/type:\s*"AddonCollectionGet"/g) || []).length, 1);
  assert.equal((accountSource.match(/\/api\/addonCollectionGet/g) || []).length, 1);
  assert.match(configureSource, /const collection = await session\.readAddonCollection\(\{/);
  assert.match(
    configureSource,
    /onApproved\(\) \{\s*if \(!providerOperationIsCurrent\(operation\)\) return;\s*clearApprovalMaterial\(operation\)/
  );
  assert.match(configureSource, /const completed = await persistSelection\(decision, operation\)/);
  assert.match(configureSource, /installConfigured\(\)/);
  assert.match(configureSource, /Provider import failed\. Your Stremio account was not changed\./);
});

test("install stage preserves Android external-player setup guidance", () => {
  const html = fs.readFileSync(publicPath("configure.html"), "utf8");
  const css = fs.readFileSync(publicPath("configure.css"), "utf8");
  const guidance = html.match(
    /<div id="installPlaybackGuidance"[^>]*>[\s\S]*?<\/div>/i
  );

  assert.ok(guidance, "playback guidance container must remain present");
  assert.match(guidance[0], /class="player-version-note"/i);
  assert.match(guidance[0], /Android Mobile <strong>2\.7\.1<\/strong>/i);
  assert.match(guidance[0], /Android TV <strong>1\.14\.1<\/strong>/i);
  assert.match(guidance[0], /Mobile 2\.1\.5 has a known replay bug/i);
  assert.match(css, /\.player-version-note\s*\{/);
  const instructionList = guidance[0].match(
    /<ol class="player-setup-list">([\s\S]*?)<\/ol>/i
  );
  assert.ok(instructionList, "ordered playback instructions must remain present");
  const instructions = [...instructionList[1].matchAll(/<li>([\s\S]*?)<\/li>/gi)].map((match) =>
    match[1].replace(/<[^>]+>/g, " ").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim()
  );

  assert.equal(instructions.length, 4);
  assert.match(instructions[0], /install the generated Jumpgate addon in Stremio/i);
  assert.match(instructions[0], /keep its private install link to yourself/i);
  assert.match(instructions[0], /never tick Apply for all profiles/i);
  assert.match(instructions[0], /Manage Profiles/i);
  assert.match(instructions[1], /Inside each Stremio profile you use with Jumpgate/i);
  assert.match(instructions[1], /Settings > Playback > Default player to External player/i);
  assert.match(instructions[1], /Ask for PIN again after to Never/i);
  assert.match(instructions[2], /In Stremio, start a Jumpgate source/i);
  assert.match(instructions[2], /Jumpgate Manager/i);
  assert.match(instructions[3], /Android opens the player chooser, select Jumpgate/i);
  assert.match(guidance[0], /Use <strong>Just once<\/strong> while testing/i);
  assert.match(guidance[0], /<strong>Always<\/strong> can affect matching launches from other apps/i);
  assert.match(guidance[0], /different stream scheme may ask again/i);
  assert.match(
    guidance[0],
    /<details class="player-setup-help">\s*<summary>Android skipped the chooser\?<\/summary>[\s\S]*?<\/details>/i
  );
  assert.match(guidance[0], /clear only the other player's <strong>Open by default<\/strong> or <strong>Set as default<\/strong>/i);
  assert.match(guidance[0], /Toggling Stremio's player setting does not clear Android's remembered external app/i);
  assert.match(guidance[0], /Do not clear Stremio app data or sign out/i);
  assert.match(guidance[0], /class="profile-note player-setup-note"[^>]*role="note"/);
  assert.match(html, /<section class="stage-block install-stage"[^>]*aria-describedby="installPrivacy"/);
  assert.match(html, /<input id="install"[^>]*aria-describedby="installPrivacy"/);
  assert.match(html, /<input id="installManifest"[^>]*aria-describedby="installPrivacy"/);
  assert.equal((html.match(/aria-describedby="installPrivacy"/g) || []).length, 3);
});

test("safe-flow UI is pair-gated, accessible, read-only, and profile-specific", () => {
  const html = fs.readFileSync(publicPath("configure.html"), "utf8");
  const css = fs.readFileSync(publicPath("configure.css"), "utf8");
  const configureSource = fs.readFileSync(publicPath("configure.js"), "utf8");
  const indexSource = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");

  assert.doesNotMatch(html, /installViaAccount|auto.?install|logged out|logout|fallback|ten minutes/i);
  assert.doesNotMatch(html, /premium-only/i);
  assert.match(html, /multiple Stremio profiles/i);
  assert.match(html, /matching Stremio profile active/i);
  assert.match(html, /private, profile-specific/i);
  assert.match(html, /do not share them, apply them across profiles, or tick "Apply for all profiles"/i);
  assert.match(html, /id="stremioProfilePicker"[^>]*hidden/);
  assert.match(html, /id="stremioProfileList"[^>]*role="radiogroup"/);
  assert.match(html, /id="confirmStremioProfileBtn"/);
  assert.match(html, /id="cancelStremioProfileBtn"/);
  assert.match(html, /id="connectStremioBtn"[^>]*disabled/);
  assert.match(html, /id="previewManualBtn"[^>]*disabled/);
  assert.match(html, /id="installConfiguredBtn"[^>]*disabled/);
  assert.match(html, /id="install"[^>]*readonly[^>]*disabled/);
  assert.match(html, /id="installManifest"[^>]*readonly[^>]*disabled/);
  assert.match(html, /id="copyInstallBtn"[^>]*data-copy="install"[^>]*disabled/);
  assert.match(html, /id="copyManifestBtn"[^>]*data-copy="installManifest"[^>]*disabled/);
  assert.match(html, /id="installMaterial"[^>]*hidden/);
  assert.match(html, /id="technicalDetails"[^>]*hidden/);
  assert.match(html, /id="bridge"[^>]*readonly[^>]*disabled/);
  assert.match(html, /id="manifest"[^>]*readonly[^>]*disabled/);
  assert.match(html, /id="copyBridgeBtn"[^>]*data-copy="bridge"[^>]*disabled/);
  assert.match(html, /id="copyTechnicalManifestBtn"[^>]*data-copy="manifest"[^>]*disabled/);
  assert.match(html, /id="stremioStatus"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(html, /id="workspaceStatus"[^>]*data-state="profile"/);
  assert.match(html, /id="workspaceStatusLabel"/);
  assert.match(html, /id="workspaceStatusText"/);
  assert.doesNotMatch(html, /id="pairTimer"[^>]*(?:role|aria-live)=/);
  assert.doesNotMatch(html, /id="stremioTimer"[^>]*(?:role|aria-live)=/);
  assert.match(html, /id="stremioQr"[^>]*alt="[^"]+"/);
  assert.match(html, /id="createProfileBtn"[^>]*aria-label="Create private Jumpgate playback profile"/);
  assert.doesNotMatch(html, /skipTraktAcknowledge|skipTraktBtn|Generate without Trakt/);
  assert.match(
    html,
    /id="profileManagement"[^>]*hidden[\s\S]*?id="connectTraktBtn"[^>]*data-management-action[^>]*aria-label="Connect account with Trakt to sync scrobbles and watched history"[^>]*disabled/
  );
  assert.match(
    html,
    /class="trakt-brand-panel"[^>]*aria-hidden="true"[\s\S]*?class="trakt-lockup"[^>]*alt=""/
  );
  assert.match(html, /class="trakt-action-copy"[^>]*aria-hidden="true"[\s\S]*?<strong[^>]*>Connect account<\/strong>/);
  assert.doesNotMatch(html, /trakt-action-main|trakt-connect/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /@media \(max-width:/);
  assert.match(indexSource, /fs\.readFileSync\(CONFIGURE_TEMPLATE_PATH, "utf8"\)/);
  assert.doesNotMatch(indexSource, /res\.end\(`<!DOCTYPE html>/);
  assert.doesNotMatch(configureSource, /\.style\./);
  assert.match(configureSource, /setInterval\(renderPairTimer, 1000\)/);
  assert.doesNotMatch(configureSource, /setInterval\(renderPairStatus, 1000\)/);
  assert.match(configureSource, /pairExpiryAnnounced/);
  assert.match(configureSource, /function clearApprovalMaterial\(operation\)/);
  assert.match(configureSource, /link\.removeAttribute\("href"\)/);
  assert.match(configureSource, /code\.textContent = ""/);
  assert.match(configureSource, /setHidden\(byId\("installMaterial"\), !installReady\)/);
  assert.match(configureSource, /privateInstallUrl = body\.installUrl/);
  assert.match(configureSource, /privateManifestUrl = body\.manifestUrl/);
  assert.match(configureSource, /privateBridgeBaseUrl = body\.bridgeBaseUrl/);
  assert.doesNotMatch(configureSource, /privateInstallUrl = value\.installUrl/);
  assert.match(configureSource, /setHidden\(byId\("technicalDetails"\), !technicalReady\)/);
  assert.match(configureSource, /const manifestReady = installReady && Boolean\(privateManifestUrl\)/);
  assert.match(configureSource, /const technicalReady = manifestReady && Boolean\(privateBridgeBaseUrl\)/);
  assert.match(configureSource, /manifestInput\.value = manifestReady \? privateManifestUrl : ""/);
  assert.doesNotMatch(configureSource, /byId\("(?:bridge|manifest)"\)\.value = value\./);
  assert.match(configureSource, /document\.execCommand\("copy"\)/);
  assert.equal((configureSource.match(/installConfigured\(\)/g) || []).length, 1);
  assert.match(configureSource, /if \(!button\.disabled\) copyField\(button\.dataset\.copy\)/);
  assert.match(
    configureSource,
    /connectStremioBtn"\)\.disabled = providerBusy \|\| !\(hasConfig && pairedForConfig && managementCsrf\)/
  );
  assert.match(
    configureSource,
    /previewManualBtn"\)\.disabled = providerBusy \|\| !\(hasConfig && pairedForConfig && managementCsrf\)/
  );
  assert.match(configureSource, /if \(!profileManagementApi \|\| !managementCsrf\)/);
  assert.match(configureSource, /setAttribute\("action", "\/api\/profile\/trakt\/connect"\)/);
  assert.match(configureSource, /setAttribute\("name", "csrf"\)/);
  assert.match(configureSource, /csrf\.value = authority\.csrf/);
  assert.match(configureSource, /form\.submit\(\)/);
  assert.match(configureSource, /managementTraktConnectProtocol === "form-v2"/);
  assert.match(configureSource, /await api\.connectTrakt\(\)/);
  assert.match(configureSource, /browser\.location\.assign\(target\)/);
  assert.doesNotMatch(configureSource, /fetch\("\/auth\/trakt\/start"/);
  assert.match(
    indexSource,
    /app\.get\(\s*"\/api\/profile\/trakt\/connect\/continue",\s*asyncHandler\(requireManagementTraktContinuationIpRateLimit\)/
  );
  assert.doesNotMatch(indexSource, /app\.(?:get|post)\("\/auth\/trakt(?:\/start)?"/);
  assert.doesNotMatch(indexSource, /\/v1\/trakt\/token|\/auth\/token/);
});

test("normalizeStremioProfileChoices supports multi-profile and legacy single-profile collections", () => {
  const masterAddon = descriptor("master-stream", ["stream"]);
  const subAddon = descriptor("sub-subs", ["subtitles"]);
  const catalogOnly = descriptor("catalog-only", ["catalog"]);

  const multi = client.normalizeStremioProfileChoices({
    addons: [masterAddon],
    lastModified: "2026-12-22T10:00:00Z",
    profiles: [
      {
        id: "master_1",
        name: "Living Room",
        isMaster: true,
        canManageAddons: true,
        addons: [masterAddon],
        lastModified: "2026-12-22T10:00:00Z",
      },
      {
        id: "sub_2",
        name: "Kids",
        isMaster: false,
        canManageAddons: false,
        addons: [catalogOnly],
        lastModified: null,
      },
      {
        id: "sub_3",
        name: "Partner",
        isMaster: false,
        canManageAddons: true,
        addons: [subAddon],
        lastModified: null,
      },
    ],
  });
  assert.equal(multi.length, 3);
  assert.equal(multi[0].candidateCount, 1);
  assert.equal(multi[1].candidateCount, 0);
  assert.equal(multi[1].canManageAddons, false);
  assert.equal(multi[2].candidateCount, 1);

  const single = client.normalizeStremioProfileChoices({
    addons: [masterAddon],
    lastModified: "2026-12-22T10:00:00Z",
  });
  assert.equal(single.length, 1);
  assert.equal(single[0].isMaster, true);
  assert.equal(single[0].candidateCount, 1);
});

test("multi-profile Stremio Link import lets user pick a sub-profile and warns on locked addons", async () => {
  const masterAddon = descriptor("master-provider", ["stream"]);
  const partnerAddon = descriptor("partner-provider", ["stream"]);
  const catalogOnly = descriptor("catalog-only", ["catalog"]);
  const backedUpCollections = [];
  const importedDescriptors = [];
  let includeProfilesSeen = null;

  const accountClient = {
    async createLinkSession() {
      return {
        code: "MULTI-1",
        link: "https://link.stremio.com/?code=MULTI-1",
        qrcode: "data:image/png;base64,cXJjb2Rl",
        expiresAt: Date.now() + 60_000,
        async readAddonCollection({ onApproved, includeProfiles }) {
          includeProfilesSeen = includeProfiles;
          if (onApproved) onApproved();
          return {
            addons: [masterAddon],
            lastModified: "2026-12-22T10:00:00Z",
            profiles: [
              {
                id: "master_1",
                name: "Main",
                isMaster: true,
                canManageAddons: true,
                addons: [masterAddon],
                lastModified: "2026-12-22T10:00:00Z",
              },
              {
                id: "sub_kids",
                name: "Kids",
                isMaster: false,
                canManageAddons: true,
                addons: [catalogOnly],
                lastModified: null,
              },
              {
                id: "sub_partner",
                name: "Partner",
                isMaster: false,
                canManageAddons: false,
                addons: [partnerAddon],
                lastModified: null,
              },
            ],
          };
        },
      };
    },
  };

  const harness = createRaceHarness(({ url, method, request }) => {
    if (url === "/api/profile/providers/preview" && method === "POST") {
      const body = JSON.parse(request.body);
      return jsonResponse(200, {
        ok: true,
        providers: body.descriptors.map((item) => ({
          manifestId: item.manifest.id,
          name: item.manifest.name,
          gatewayEligible: true,
          supportsStream: true,
        })),
      });
    }
    if (url === "/api/profile/backups" && method === "POST") {
      backedUpCollections.push(JSON.parse(request.body).collection);
      return jsonResponse(200, { ok: true, backup: { id: "backup-partner" } });
    }
    if (url === "/api/profile/providers" && method === "PUT") {
      const body = JSON.parse(request.body);
      importedDescriptors.push(body.descriptors);
      return jsonResponse(200, { ok: true, count: body.descriptors.length, revision: 5 });
    }
    return undefined;
  }, accountClient);

  await harness.pair();
  harness.elements.get("connectStremioBtn").dispatch("click");
  await waitFor(
    () => !harness.elements.get("stremioProfilePicker").classList.contains("hidden"),
    "Stremio profile picker did not appear"
  );
  assert.equal(includeProfilesSeen, true);

  const radios = harness.elements.get("stremioProfileList").querySelectorAll("input[data-stremio-profile-index]");
  assert.equal(radios.length, 3);
  assert.equal(radios[0].checked, true);
  assert.match(elementText(harness.elements.get("stremioProfileList")), /addons locked by main profile/i);

  // Choosing a profile with zero stream/subtitle providers keeps picker open with an error.
  radios[0].checked = false;
  radios[1].checked = true;
  harness.elements.get("confirmStremioProfileBtn").dispatch("click");
  assert.equal(harness.elements.get("stremioProfilePicker").classList.contains("hidden"), false);
  assert.match(harness.elements.get("stremioStatus").textContent, /No stream or subtitle providers were found in Kids/);

  // Switching to Partner and confirming loads Partner's providers only.
  radios[1].checked = false;
  radios[2].checked = true;
  harness.elements.get("confirmStremioProfileBtn").dispatch("click");
  await waitFor(
    () => !harness.elements.get("providerPreview").classList.contains("hidden"),
    "provider preview did not appear after selecting sub-profile"
  );
  assert.equal(harness.elements.get("stremioProfilePicker").classList.contains("hidden"), true);

  harness.elements.get("confirmProvidersBtn").dispatch("click");
  await waitFor(
    () => harness.elements.get("installConfiguredBtn").disabled === false,
    "install did not unlock after sub-profile import"
  );
  assert.deepEqual(backedUpCollections, [[partnerAddon]]);
  assert.deepEqual(importedDescriptors, [[partnerAddon]]);
  assert.match(harness.elements.get("stremioStatus").textContent, /Imported 1 provider into Jumpgate/);
  assert.match(harness.elements.get("stremioStatus").textContent, /Stremio profile Partner/);
  assert.match(harness.elements.get("stremioStatus").textContent, /never tick 'Apply for all profiles'/);
  assert.match(harness.elements.get("stremioStatus").textContent, /Manage Profiles/);
});

test("single-profile Stremio Link skips profile picker and opens provider preview directly", async () => {
  const masterAddon = descriptor("solo-provider", ["stream"]);
  const accountClient = {
    async createLinkSession() {
      return {
        code: "SOLO-1",
        link: "https://link.stremio.com/?code=SOLO-1",
        qrcode: "data:image/png;base64,cXJjb2Rl",
        expiresAt: Date.now() + 60_000,
        async readAddonCollection({ onApproved }) {
          if (onApproved) onApproved();
          return {
            addons: [masterAddon],
            lastModified: "2026-12-22T10:00:00Z",
            profiles: [
              {
                id: "master_1",
                name: "Main profile",
                isMaster: true,
                canManageAddons: true,
                addons: [masterAddon],
                lastModified: "2026-12-22T10:00:00Z",
              },
            ],
          };
        },
      };
    },
  };

  const harness = createRaceHarness(undefined, accountClient);
  await harness.pair();
  harness.elements.get("connectStremioBtn").dispatch("click");
  await waitFor(
    () => !harness.elements.get("providerPreview").classList.contains("hidden"),
    "provider preview did not open directly for single-profile account"
  );
  assert.equal(harness.elements.get("stremioProfilePicker").classList.contains("hidden"), true);
});

test("management auth expiry while Stremio profile picker is open cancels and clears picker state", async () => {
  const masterAddon = descriptor("master-provider", ["stream"]);
  const subAddon = descriptor("sub-provider", ["stream"]);
  let linkSignal = null;
  const accountClient = {
    async createLinkSession({ signal }) {
      linkSignal = signal;
      return {
        code: "RACE-PROF",
        link: "https://link.stremio.com/?code=RACE-PROF",
        qrcode: "data:image/png;base64,cXJjb2Rl",
        expiresAt: Date.now() + 60_000,
        async readAddonCollection({ onApproved }) {
          if (onApproved) onApproved();
          return {
            addons: [masterAddon],
            lastModified: "2026-12-22T10:00:00Z",
            profiles: [
              { id: "m", name: "Main", isMaster: true, canManageAddons: true, addons: [masterAddon], lastModified: "2026-12-22T10:00:00Z" },
              { id: "s", name: "Sub", isMaster: false, canManageAddons: true, addons: [subAddon], lastModified: null },
            ],
          };
        },
      };
    },
  };

  const harness = createRaceHarness(({ url, deviceCallCount }) => {
    if (url === "/api/profile/devices" && deviceCallCount === 2) {
      return jsonResponse(401, { ok: false, error: "management_auth_required" });
    }
    return undefined;
  }, accountClient);

  await harness.pair();
  await waitFor(
    () => harness.elements.get("refreshDevicesBtn").disabled === false,
    "initial device refresh did not settle"
  );
  harness.elements.get("connectStremioBtn").dispatch("click");
  await waitFor(
    () => !harness.elements.get("stremioProfilePicker").classList.contains("hidden"),
    "Stremio profile picker did not appear"
  );

  harness.elements.get("refreshDevicesBtn").dispatch("click");
  await waitFor(
    () => /Management authorization expired/.test(harness.elements.get("pairStatus").textContent),
    "management expiry did not trigger"
  );

  assert.equal(linkSignal.aborted, true);
  assert.equal(harness.elements.get("stremioProfilePicker").classList.contains("hidden"), true);
  assert.equal(harness.elements.get("stremioProfileList").children.length, 0);
  assert.equal(harness.elements.get("providerPreview").classList.contains("hidden"), true);
  assert.equal(harness.elements.get("installConfiguredBtn").disabled, true);

  // Confirming after invalidation is a no-op and starts zero provider requests.
  harness.elements.get("confirmStremioProfileBtn").dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(harness.providerCalls, []);
});

test("canceling Stremio profile picker clears state and releases the provider mutex", async () => {
  const masterAddon = descriptor("master-provider", ["stream"]);
  const subAddon = descriptor("sub-provider", ["stream"]);
  const accountClient = {
    async createLinkSession() {
      return {
        code: "CANCEL-PROF",
        link: "https://link.stremio.com/?code=CANCEL-PROF",
        qrcode: "data:image/png;base64,cXJjb2Rl",
        expiresAt: Date.now() + 60_000,
        async readAddonCollection({ onApproved }) {
          if (onApproved) onApproved();
          return {
            addons: [masterAddon],
            lastModified: "2026-12-22T10:00:00Z",
            profiles: [
              { id: "m", name: "Main", isMaster: true, canManageAddons: true, addons: [masterAddon], lastModified: "2026-12-22T10:00:00Z" },
              { id: "s", name: "Sub", isMaster: false, canManageAddons: true, addons: [subAddon], lastModified: null },
            ],
          };
        },
      };
    },
  };

  const harness = createRaceHarness(undefined, accountClient);
  await harness.pair();
  harness.elements.get("connectStremioBtn").dispatch("click");
  await waitFor(
    () => !harness.elements.get("stremioProfilePicker").classList.contains("hidden"),
    "Stremio profile picker did not appear"
  );

  harness.elements.get("cancelStremioProfileBtn").dispatch("click");
  await waitFor(
    () => harness.elements.get("stremioProfilePicker").classList.contains("hidden"),
    "Stremio profile picker did not close on cancel"
  );
  assert.equal(harness.elements.get("stremioProfileList").children.length, 0);
  assert.equal(harness.elements.get("connectStremioBtn").disabled, false);
  assert.match(harness.elements.get("stremioStatus").textContent, /canceled/i);
});
