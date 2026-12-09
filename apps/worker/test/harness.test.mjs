// Self-test of the local MZOK runner (test/harness/mzok-local.mjs) that the service registration harness drives
// (plan v2, board #1949, P0). It keeps the runner honest across Miniflare upgrades. Loopback only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHmac, randomBytes } from "node:crypto";
import { startLocalMzok } from "./harness/mzok-local.mjs";

const ORIGIN = "https://beacon.harness.test";
const GHOST = "https://ghost.harness.test";
const KEY = "harness-self-test-relay-key-0123456789abcdef";
const POLICY = { key: KEY, beaconPath: "/auth/relay-proof" };
let mzok;
let beacon;

before(async () => {
  beacon = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const n = url.searchParams.get("n") ?? "";
    if (url.pathname !== POLICY.beaconPath || !/^[0-9a-f]{32}$/.test(n)) return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ mac: createHmac("sha256", KEY).update(`${n}|${ORIGIN}`).digest("hex") }));
  });
  await new Promise((r) => beacon.listen(0, "127.0.0.1", r));
  mzok = await startLocalMzok({
    policies: { SELF_X01: POLICY, GHOST_X01: POLICY },
    routes: { [ORIGIN]: `http://127.0.0.1:${beacon.address().port}` },
    devices: [{ id: "SELF_X01", url: ORIGIN, kind: "service" }, { id: "GHOST_X01", url: GHOST, kind: "service" }],
  });
});

after(async () => {
  await mzok?.dispose();
  beacon?.close();
});

const call = (method, path, { token, body } = {}) => fetch(mzok.url + path, {
  method, redirect: "manual", body: body === undefined ? undefined : JSON.stringify(body),
  headers: token ? { authorization: `Bearer ${mzok.tokens[token]}` } : {},
});

test("runner: health answers 200 over the loopback front", async () => {
  assert.match(mzok.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const res = await call("GET", "/v1/health");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.name, "mzok");
  assert.equal(body.version, mzok.version);
});

test("runner: the seeded id relays with the exact Location after a routed beacon proof", async () => {
  const since = mzok.log().seq;
  const res = await call("GET", "/go/SELF_X01/app/auth/callback?code=c&state=s");
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), `${ORIGIN}/app/auth/callback?code=c&state=s`);
  const { outbound } = mzok.log(since);
  assert.equal(outbound.length, 1);
  assert.deepEqual([outbound[0].origin, outbound[0].path, outbound[0].queryKeys, outbound[0].authorization, outbound[0].routed, outbound[0].status],
    [ORIGIN, "/auth/relay-proof", ["n"], false, true, 200]);
});

test("runner: an unrouted origin cannot prove itself, so /go answers 502", async () => {
  const since = mzok.log().seq;
  const res = await call("GET", "/go/GHOST_X01/");
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, "relay_unverified");
  const { outbound } = mzok.log(since);
  assert.deepEqual(outbound.map((e) => [e.origin, e.routed, e.status]), [[GHOST, false, 404]]);
});

test("runner: an armed fault fires once and the log keeps token classes, never values", async () => {
  const since = mzok.log().seq;
  const armed = await fetch(`${mzok.url}/__harness/fault`, {
    method: "POST", body: JSON.stringify({ match: "PUT /v1/devices/scratch", mode: "status", status: 500, times: 1 }),
  });
  assert.equal(armed.status, 200);
  const first = await call("PUT", "/v1/devices/scratch-1", { token: "registry", body: { url: "https://scratch.harness.test" } });
  assert.equal(first.status, 500);
  assert.equal((await first.json()).error, "harness_fault");
  const second = await call("PUT", "/v1/devices/scratch-1", { token: "registry", body: { url: "https://scratch.harness.test" } });
  assert.equal(second.status, 200);
  assert.equal((await second.json()).device.url, "https://scratch.harness.test");
  // 0.5.0: the operator token is known but its scope is the relay policies, so a registry read is 403, not 401.
  assert.equal((await call("GET", "/v1/devices/scratch-1", { token: "operator" })).status, 403);
  const log = await (await fetch(`${mzok.url}/__harness/log?since=${since}`)).json();
  assert.deepEqual(log.requests.map((e) => [e.method, e.path, e.status, e.token, e.fault]), [
    ["PUT", "/v1/devices/scratch-1", 500, "registry", "status"],
    ["PUT", "/v1/devices/scratch-1", 200, "registry", null],
    ["GET", "/v1/devices/scratch-1", 403, "operator", null],
  ]);
  const text = JSON.stringify(mzok.log());
  for (const value of [...Object.values(mzok.tokens), KEY]) assert.equal(text.includes(value), false);
});

test("runner: a base64 kek stores a D1 policy that relays; any other kek format refuses to start", async () => {
  for (const kek of [randomBytes(32).toString("hex"), randomBytes(32).toString("base64url"), randomBytes(16).toString("base64"), "x"]) {
    await assert.rejects(startLocalMzok({ tokens: { kek } }), /kek must be base64 of 32 bytes/);
  }
  const kek = randomBytes(32).toString("base64");
  const other = await startLocalMzok({
    tokens: { kek }, routes: { [ORIGIN]: `http://127.0.0.1:${beacon.address().port}` },
    devices: [{ id: "SELF_X01", url: ORIGIN, kind: "service" }],
  });
  try {
    assert.equal(other.tokens.kek, kek);
    const put = await fetch(`${other.url}/v1/relay-policies/SELF_X01`, {
      method: "PUT", headers: { authorization: `Bearer ${other.tokens.operator}` }, body: JSON.stringify(POLICY),
    });
    assert.equal(put.status, 200);
    const res = await fetch(`${other.url}/go/SELF_X01/`, { redirect: "manual" });
    assert.equal(res.status, 302, "no MZOK_RELAY_POLICIES here: the key came from D1 under the bound KEK");
    assert.equal(res.headers.get("location"), `${ORIGIN}/`);
  } finally {
    await other.dispose();
  }
});
