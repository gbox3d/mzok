// 실제 route + Web Crypto 를 사용하고 외부 증명 서버와 D1 행만 대체한다. 외부 통신은 없다.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import worker from "../src/index.js";

const KEY = "independent-device-proof-key-for-tests-only";
const ORIGIN = "https://device.example";
const POLICY = { device: { key: KEY, beaconPath: "/auth/relay-proof" } };
const CALLBACK = "https://mzok.example/go/device/app/auth/callback?code=private-code&state=x%20y&state=z";
const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

function env(url = ORIGIN, policy = POLICY) {
  return {
    MZOK_RELAY_POLICIES: JSON.stringify(policy),
    DB: { prepare: () => ({ bind: () => ({ first: async () => url === null ? null : ({ url }) }) }) },
  };
}

function proof(url, key = KEY, signedOrigin = ORIGIN) {
  const nonce = new URL(url).searchParams.get("n");
  return json({ mac: createHmac("sha256", key).update(`${nonce}|${signedOrigin}`).digest("hex") });
}

async function failed(response, status, error) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("location"), null);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  const text = await response.text();
  assert.equal(text.includes("private-code"), false);
  assert.equal(text.includes("x%20y"), false);
  assert.equal(JSON.parse(text).error, error);
}

test("valid per-device proof permits exactly one redirect and preserves callback query bytes", async (t) => {
  const nonces = new Set();
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, ORIGIN);
    assert.equal(parsed.pathname, "/auth/relay-proof");
    assert.deepEqual([...parsed.searchParams.keys()], ["n"]);
    assert.match(parsed.searchParams.get("n"), /^[0-9a-f]{32}$/);
    assert.equal(nonces.has(parsed.searchParams.get("n")), false);
    nonces.add(parsed.searchParams.get("n"));
    assert.equal(init.redirect, "manual");
    assert.deepEqual(init.headers, { accept: "application/json" });
    assert.ok(init.signal instanceof AbortSignal);
    return proof(url);
  });
  for (const [url, method, location] of [
    [CALLBACK, "GET", ORIGIN + "/app/auth/callback?code=private-code&state=x%20y&state=z"],
    ["https://mzok.example/go/device", "GET", ORIGIN + "/"],
    ["https://mzok.example/go/device/", "HEAD", ORIGIN + "/"],
    ["https://mzok.example/go/device//other.example/path", "GET", ORIGIN + "//other.example/path"],
  ]) {
    const response = await worker.fetch(new Request(url, { method, headers: { authorization: "Bearer must-not-forward" } }), env());
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), location);
    assert.equal(new URL(response.headers.get("location")).origin, ORIGIN);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(await response.text(), "");
  }
  assert.equal(nonces.size, 4);
});

test("plain HTTP and cf-visitor HTTP are rejected before any destination fetch", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("no beacon request expected"));
  for (const request of [new Request(CALLBACK.replace("https:", "http:")), new Request(CALLBACK, { headers: { "cf-visitor": '{"scheme":"http"}' } })]) {
    await failed(await worker.fetch(request, env()), 403, "https_required");
  }
});

test("missing, malformed and unsafe trusted policies fail closed independently of registry rows", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("no beacon request expected"));
  for (const policies of [null, {}, { other: POLICY.device }, { device: { ...POLICY.device, key: "short" } }, { device: { ...POLICY.device, beaconPath: "//elsewhere.example/proof" } }, { device: { ...POLICY.device, beaconPath: "/x/../proof" } }, { device: { ...POLICY.device, beaconPath: "/proof?key=oops" } }]) {
    await failed(await worker.fetch(new Request(CALLBACK), env(ORIGIN, policies)), 503, "relay_unconfigured");
  }
  const invalid = env(); invalid.MZOK_RELAY_POLICIES = "{";
  await failed(await worker.fetch(new Request(CALLBACK), invalid), 503, "relay_unconfigured");
});

test("only a canonical HTTPS origin is eligible, regardless of permissive registry URL storage", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("no beacon request expected"));
  for (const target of ["http://device.example", "https://device.example/base", "https://device.example/", "https://user:pw@device.example", "https://device.example?q=x", "https://device.example#x", "https://device.example:443", "https://UPPER.example", "not-a-url"]) {
    await failed(await worker.fetch(new Request(CALLBACK), env(target)), 502, "relay_unverified");
  }
});

test("wrong key, origin or replayed nonce cannot authorize a redirect", async (t) => {
  let mode = "key";
  t.mock.method(globalThis, "fetch", (url) => {
    if (mode === "key") return proof(url, "another-key");
    if (mode === "origin") return proof(url, KEY, "https://attacker.example");
    return json({ mac: createHmac("sha256", KEY).update(`00000000000000000000000000000000|${ORIGIN}`).digest("hex") });
  });
  for (mode of ["key", "origin", "nonce"]) await failed(await worker.fetch(new Request(CALLBACK), env()), 502, "relay_unverified");
});

test("beacon redirects, errors, malformed and oversized responses fail closed", async (t) => {
  let responseFactory;
  t.mock.method(globalThis, "fetch", async () => responseFactory());
  for (responseFactory of [
    () => new Response(null, { status: 302, headers: { location: "https://attacker.example" } }),
    () => new Response("denied", { status: 403 }),
    () => { throw new Error("offline"); },
    () => new Response("{}", { headers: { "content-type": "text/html" } }),
    () => new Response("not-json", { headers: { "content-type": "application/json" } }),
    () => json({ mac: "invalid" }),
    () => json({ mac: "f".repeat(64), padding: "x".repeat(1024) }),
    () => new Response("{}", { headers: { "content-type": "application/json", "content-length": "99999" } }),
  ]) await failed(await worker.fetch(new Request(CALLBACK), env()), 502, "relay_unverified");
});

test("beacon timeout aborts without forwarding callback credentials", async (t) => {
  t.mock.method(globalThis, "fetch", (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await failed(await worker.fetch(new Request(CALLBACK), env()), 502, "relay_unverified");
  } finally {
    clearInterval(keepAlive);
  }
});
