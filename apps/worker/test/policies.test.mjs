// 0.5.0 relay policies: three token scopes, create-only central PUT, operator upsert and tombstone, central
// compensation, AES-GCM keys at rest, the log, the runtime schema, and /go reading D1 first, then the old secret.
// Real workerd + D1 through Miniflare; beacon fetches are answered in-process. Nothing leaves the machine.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createHash, createHmac, randomBytes, webcrypto } from "node:crypto";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import worker from "../src/index.js";

const BASE = "https://mzok.example.workers.dev";
const PAGE = "https://gbox3d.github.io";
const TOKENS = { registry: "registry-token-for-policy-tests", central: "central-token-for-policy-tests", operator: "operator-token-for-policy-tests" };
const KEK = randomBytes(32).toString("base64");
const PATH = "/auth/relay-proof";
const ALL = ["0001_init.sql", "0002_simplify.sql", "0003_device_kind.sql", "0004_relay_policies.sql"];
const POLICY_FIELDS = ["beaconPath", "createdAt", "id", "keySha12", "requestTag", "revokedAt", "scope", "source", "usable"];
const hex = () => randomBytes(32).toString("hex");
const sha = (text) => createHash("sha256").update(text).digest("hex");
const tag = () => randomBytes(12).toString("base64url");

// Every key this file writes or configures, and every answer body: the last test checks none leaked.
const keys = new Set();
const answers = [];
const newKey = () => { const key = hex(); keys.add(key); return key; };

// origin -> {key, path}: what the in-process beacon of that origin signs with.
const beacons = new Map();
const SECRET = {
  SECRET_svc: { key: newKey(), beaconPath: PATH },
  SECRET_dev: { key: newKey(), beaconPath: "/api/v1/auth/relay-proof" },
  SECRET_tomb: { key: newKey(), beaconPath: PATH },
  SECRET_shadow: { key: newKey(), beaconPath: PATH },
  SECRET_bad: { key: "short", beaconPath: PATH },
};
let main;

function beaconAnswer(request) {
  const url = new URL(request.url);
  const entry = beacons.get(url.origin);
  if (!entry || url.pathname !== entry.path) return new Response("no route", { status: 404 });
  const mac = createHmac("sha256", entry.key).update(`${url.searchParams.get("n")}|${url.origin}`).digest("hex");
  return new Response(JSON.stringify({ mac }), { headers: { "content-type": "application/json" } });
}

async function runtime({ bindings, migrations = ALL }) {
  const root = new URL("../", import.meta.url);
  const names = (await readdir(new URL("src/", root))).filter((n) => n.endsWith(".js"));
  names.sort((a, b) => (a === "index.js" ? -1 : b === "index.js" ? 1 : a.localeCompare(b)));
  const mf = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: fileURLToPath(root),
    modules: names.map((n) => ({ type: "ESModule", path: fileURLToPath(new URL(`src/${n}`, root)) })),
    compatibilityDate: "2026-09-01",
    d1Databases: ["DB"],
    bindings,
    outboundService: beaconAnswer,
  }));
  const db = await mf.getD1Database("DB");
  for (const name of migrations) await migrate(db, name);
  return { mf, db };
}

async function migrate(db, name) {
  const sql = await readFile(new URL(`../migrations/${name}`, import.meta.url), "utf8");
  for (const statement of sql.replace(/--.*$/gm, "").split(";")) {
    if (statement.trim()) await db.prepare(statement).run();
  }
}

const mainBindings = (extra = {}) => ({
  MZOK_TOKEN: TOKENS.registry, MZOK_CENTRAL_TOKEN: TOKENS.central, MZOK_OPERATOR_TOKEN: TOKENS.operator,
  MZOK_POLICY_KEK: KEK, MZOK_RELAY_POLICIES: JSON.stringify(SECRET), ...extra,
});

before(async () => {
  main = await runtime({ bindings: mainBindings() });
});

after(() => main?.mf.dispose());

async function call(rt, method, path, { token, body, headers = {} } = {}) {
  const sent = { ...headers };
  if (token) sent.authorization = `Bearer ${TOKENS[token] ?? token}`;
  const res = await rt.mf.dispatchFetch(BASE + path, {
    method, headers: sent, redirect: "manual",
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  answers.push(text);
  const isJson = /^application\/json/.test(res.headers.get("content-type") ?? "");
  return { status: res.status, headers: res.headers, text, json: text && isJson ? JSON.parse(text) : null };
}

// A device record served by an in-process beacon that signs with beaconKey (null: unrouted).
async function device(rt, id, kind, beaconKey, path = PATH) {
  const origin = `https://${id.toLowerCase().replace(/_/g, "-")}.example`;
  if (beaconKey) beacons.set(origin, { key: beaconKey, path });
  const res = await call(rt, "PUT", `/v1/devices/${id}`, { token: "registry", body: { url: origin, kind } });
  assert.equal(res.status, 200);
  return origin;
}

const put = (rt, id, token, body) => call(rt, "PUT", `/v1/relay-policies/${id}`, { token, body });
const go = (rt, id, rest = "/app/auth/callback?code=c&state=s") => call(rt, "GET", `/go/${id}${rest}`);
const row = (rt, id) => rt.db.prepare("SELECT * FROM relay_policies WHERE id = ?").bind(id).first();
const logOf = async (rt, id) => (await rt.db.prepare("SELECT * FROM relay_policy_log WHERE id = ? ORDER BY seq").bind(id).all()).results;
const errorOf = (res) => [res.status, res.json?.error];

async function schemaOf(db) {
  const tables = {};
  for (const name of ["relay_policies", "relay_policy_log"]) {
    const master = await db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE tbl_name = ? ORDER BY type, name").bind(name).all();
    const columns = await db.prepare(`PRAGMA table_xinfo(${name})`).all();
    const indexes = await db.prepare(`PRAGMA index_list(${name})`).all();
    tables[name] = {
      master: master.results.map((r) => ({ ...r, sql: r.sql?.replace(/\s+/g, " ") ?? null })),
      columns: columns.results,
      indexes: indexes.results,
    };
  }
  return tables;
}

async function tableNames(db) {
  return (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'relay_%' ORDER BY name").all()).results.map((r) => r.name);
}

test("scopes: registry, central and operator each reach their own routes; unknown 401, out of scope 403", async () => {
  await device(main, "SCOPE_svc", "service", null);
  await device(main, "SCOPE_del", "device", null);
  const policyBody = { key: newKey(), beaconPath: PATH, requestTag: tag() };
  const cases = [
    // [method, path, body, {registry, central, operator}]
    ["GET", "/v1/devices", undefined, { registry: 200, central: 403, operator: 403 }],
    ["GET", "/v1/devices/SCOPE_svc", undefined, { registry: 200, central: 200, operator: 403 }],
    ["PUT", "/v1/devices/SCOPE_svc", { url: "https://moved.example" }, { registry: 200, central: 403, operator: 403 }],
    ["DELETE", "/v1/devices/SCOPE_del", undefined, { registry: 200, central: 403, operator: 403 }],
    ["GET", "/v1/relay-policies", undefined, { registry: 403, central: 403, operator: 200 }],
    ["GET", "/v1/relay-policies/SCOPE_svc", undefined, { registry: 403, central: 200, operator: 404 }],
    ["PUT", "/v1/relay-policies/SCOPE_none", policyBody, { registry: 403, central: 404, operator: 200 }],
    ["DELETE", "/v1/relay-policies/SCOPE_gone", undefined, { registry: 403, central: 404, operator: 404 }],
    ["GET", "/v1/nope", undefined, { registry: 404, central: 404, operator: 404 }],
  ];
  for (const [method, path, body, expected] of cases) {
    // out-of-scope calls first, so the registry's own write lands last and the row stays as the registry left it
    for (const token of ["central", "operator", "registry"]) {
      const res = await call(main, method, path, { token, body });
      assert.equal(res.status, expected[token], `${token} ${method} ${path}`);
      if (res.status === 403) assert.equal(res.json.error, "forbidden_scope");
    }
    for (const token of ["not-a-known-token", null]) {
      assert.deepEqual(errorOf(await call(main, method, path, { token, body })), [401, "unauthorized"], `${token} ${method} ${path}`);
    }
  }
  // the central's 403 on a registry write changed nothing
  const kept = await call(main, "GET", "/v1/devices/SCOPE_svc", { token: "central" });
  assert.equal(kept.json.device.url, "https://moved.example");
  // the documented order: id (400) and method (405) come before the scope (403)
  assert.equal((await call(main, "GET", "/v1/devices/bad!id", { token: "operator" })).status, 400);
  assert.equal((await call(main, "PUT", "/v1/relay-policies/bad!id", { token: "registry", body: policyBody })).status, 400);
  assert.equal((await call(main, "POST", "/v1/relay-policies/SCOPE_svc", { token: "registry", body: {} })).status, 405);
  assert.equal((await call(main, "POST", "/v1/relay-policies", { token: "central", body: {} })).status, 405);
});

test("no CORS headers on /v1/relay-policies; the device routes keep theirs", async () => {
  const preflight = await main.mf.dispatchFetch(`${BASE}/v1/relay-policies/X_cors`, {
    method: "OPTIONS", headers: { origin: PAGE, "access-control-request-method": "PUT", "access-control-request-headers": "authorization" },
  });
  assert.equal(preflight.status, 204);
  for (const res of [
    preflight,
    await main.mf.dispatchFetch(`${BASE}/v1/relay-policies`, { headers: { origin: PAGE, authorization: `Bearer ${TOKENS.operator}` } }),
    await main.mf.dispatchFetch(`${BASE}/v1/relay-policies/`, { headers: { origin: PAGE } }),
    await main.mf.dispatchFetch(`${BASE}/v1/relay-policies/X_cors`, {
      method: "PUT", headers: { origin: PAGE, authorization: `Bearer ${TOKENS.operator}` }, body: "{}",
    }),
  ]) {
    await res.arrayBuffer();
    assert.deepEqual([...res.headers.keys()].filter((name) => name.startsWith("access-control-")), [], res.url);
  }
  const devices = await main.mf.dispatchFetch(`${BASE}/v1/devices`, { headers: { origin: PAGE, authorization: `Bearer ${TOKENS.registry}` } });
  await devices.arrayBuffer();
  assert.equal(devices.headers.get("access-control-allow-origin"), PAGE);
});

test("central PUT is create-only: an idempotent repeat is 200, anything else that exists is 409", async () => {
  const key = newKey();
  const requestTag = tag();
  await device(main, "CENTRAL_svc", "service", key);
  const first = await put(main, "CENTRAL_svc", "central", { key, beaconPath: PATH, requestTag });
  assert.equal(first.status, 200);
  assert.equal(first.json.created, true);
  assert.deepEqual(Object.keys(first.json.policy).sort(), POLICY_FIELDS);
  assert.deepEqual({ ...first.json.policy, createdAt: null }, {
    id: "CENTRAL_svc", beaconPath: PATH, source: "d1", keySha12: sha(key).slice(0, 12), requestTag, scope: "central",
    createdAt: null, revokedAt: null, usable: true,
  });
  assert.equal((await logOf(main, "CENTRAL_svc")).length, 1);

  const again = await put(main, "CENTRAL_svc", "central", { key, beaconPath: PATH, requestTag });
  assert.equal(again.status, 200);
  assert.equal(again.json.created, false);
  assert.deepEqual(again.json.policy, first.json.policy);
  for (const body of [
    { key, beaconPath: PATH, requestTag: tag() },
    { key, beaconPath: "/other/relay-proof", requestTag },
    { key: newKey(), beaconPath: PATH, requestTag },
    { key: newKey(), beaconPath: PATH, requestTag: tag() },
  ]) {
    assert.deepEqual(errorOf(await put(main, "CENTRAL_svc", "central", body)), [409, "policy_exists"]);
  }
  assert.equal((await logOf(main, "CENTRAL_svc")).length, 1, "repeats and refusals append nothing");
  assert.equal((await go(main, "CENTRAL_svc")).status, 302, "the stored key proves the beacon");

  // an operator row, even with the same key and tag, is not the central's to repeat
  const opKey = newKey();
  const opTag = tag();
  await device(main, "OPROW_svc", "service", opKey);
  assert.equal((await put(main, "OPROW_svc", "operator", { key: opKey, beaconPath: PATH, requestTag: opTag })).status, 200);
  assert.deepEqual(errorOf(await put(main, "OPROW_svc", "central", { key: opKey, beaconPath: PATH, requestTag: opTag })), [409, "policy_exists"]);

  // an id held only by the old secret exists too, and gets no D1 row
  await device(main, "SECRET_svc", "service", SECRET.SECRET_svc.key);
  assert.deepEqual(errorOf(await put(main, "SECRET_svc", "central", { key: newKey(), beaconPath: PATH, requestTag: tag() })), [409, "policy_exists"]);
  assert.deepEqual(errorOf(await put(main, "SECRET_bad", "central", { key: newKey(), beaconPath: PATH, requestTag: tag() })), [409, "policy_exists"],
    "existence is decided before the registry check");
  assert.equal(await row(main, "SECRET_svc"), null);

  // registry row missing, or not a service; no tag at all
  assert.deepEqual(errorOf(await put(main, "NOROW_svc", "central", { key: newKey(), beaconPath: PATH, requestTag: tag() })), [404, "no_device"]);
  await device(main, "CENTRAL_dev", "device", null);
  assert.deepEqual(errorOf(await put(main, "CENTRAL_dev", "central", { key: newKey(), beaconPath: PATH, requestTag: tag() })), [409, "not_a_service"]);
  await device(main, "CENTRAL_notag", "service", null);
  assert.deepEqual(errorOf(await put(main, "CENTRAL_notag", "central", { key: newKey(), beaconPath: PATH })), [400, "bad_request_tag"]);
  for (const id of ["NOROW_svc", "CENTRAL_dev", "CENTRAL_notag"]) {
    assert.equal(await row(main, id), null);
    assert.deepEqual(await logOf(main, id), []);
  }
});

test("concurrent central PUTs for one id make one row and one log entry", async () => {
  const key = newKey();
  const requestTag = tag();
  await device(main, "RACE_svc", "service", key);
  const same = await Promise.all(Array.from({ length: 8 }, () => put(main, "RACE_svc", "central", { key, beaconPath: PATH, requestTag })));
  assert.deepEqual(same.map((r) => r.status), Array(8).fill(200));
  assert.equal(same.filter((r) => r.json.created).length, 1);
  assert.equal((await logOf(main, "RACE_svc")).length, 1);

  await device(main, "RACE2_svc", "service", null);
  const crossed = await Promise.all([newKey(), newKey()].map((k) => put(main, "RACE2_svc", "central", { key: k, beaconPath: PATH, requestTag: tag() })));
  assert.deepEqual(crossed.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await logOf(main, "RACE2_svc")).length, 1);
});

test("operator PUT upserts any kind, clears a tombstone, and the scope comes from the token", async () => {
  const first = newKey();
  await device(main, "OPS_dev", "device", first);
  const made = await put(main, "OPS_dev", "operator", { key: first, beaconPath: PATH, scope: "central", requestTag: "looks-central" });
  assert.equal(made.status, 200);
  assert.equal(made.json.created, true);
  assert.equal(made.json.policy.scope, "operator", "a body scope is ignored");
  assert.equal((await go(main, "OPS_dev")).status, 302);

  const second = newKey();
  beacons.get("https://ops-dev.example").key = second;
  const replaced = await put(main, "OPS_dev", "operator", { key: second, beaconPath: PATH });
  assert.equal(replaced.json.created, false);
  assert.equal(replaced.json.policy.keySha12, sha(second).slice(0, 12));
  assert.equal(replaced.json.policy.requestTag, null);
  assert.equal((await go(main, "OPS_dev")).status, 302);

  assert.equal((await call(main, "DELETE", "/v1/relay-policies/OPS_dev", { token: "operator" })).json.revoked, true);
  assert.deepEqual(errorOf(await go(main, "OPS_dev")), [503, "relay_unconfigured"]);
  const revived = await put(main, "OPS_dev", "operator", { key: second, beaconPath: PATH });
  assert.equal(revived.json.policy.revokedAt, null);
  assert.equal((await go(main, "OPS_dev")).status, 302);

  // no registry row is needed for the operator; /go still answers 404 for it
  assert.equal((await put(main, "OPS_norow", "operator", { key: newKey(), beaconPath: PATH })).status, 200);
  assert.deepEqual(errorOf(await go(main, "OPS_norow")), [404, "no_device"]);

  const log = await logOf(main, "OPS_dev");
  assert.deepEqual(log.map((r) => [r.action, r.scope]), [["create", "operator"], ["replace", "operator"], ["revoke", "operator"], ["replace", "operator"]]);
  assert.equal(log[0].request_tag, "looks-central");
  assert.deepEqual(log.map((r) => r.key_sha12), [sha(first).slice(0, 12), sha(second).slice(0, 12), sha(second).slice(0, 12), sha(second).slice(0, 12)]);
});

test("policy PUT validates id, body, key, beacon path and request tag before writing", async () => {
  await device(main, "VALID_svc", "service", null);
  const good = { key: newKey(), beaconPath: PATH, requestTag: tag() };
  for (const token of ["central", "operator"]) {
    for (const [body, error] of [
      ["{not json", "bad_body"], ["[1,2]", "bad_body"], ["null", "bad_body"], ['"text"', "bad_body"],
      [{ ...good, key: undefined }, "bad_key"], [{ ...good, key: "x".repeat(31) }, "bad_key"], [{ ...good, key: "x".repeat(257) }, "bad_key"],
      [{ ...good, key: `${"x".repeat(40)} y` }, "bad_key"], [{ ...good, key: 12345 }, "bad_key"], [{ ...good, key: `${"é".repeat(40)}` }, "bad_key"],
      [{ ...good, beaconPath: undefined }, "bad_beacon_path"], [{ ...good, beaconPath: "relative" }, "bad_beacon_path"],
      [{ ...good, beaconPath: "//elsewhere.example/p" }, "bad_beacon_path"], [{ ...good, beaconPath: "/x/../p" }, "bad_beacon_path"],
      [{ ...good, beaconPath: "/p?key=1" }, "bad_beacon_path"], [{ ...good, beaconPath: "/a b" }, "bad_beacon_path"],
      [{ ...good, requestTag: "short" }, "bad_request_tag"], [{ ...good, requestTag: "has space here" }, "bad_request_tag"],
      [{ ...good, requestTag: "x".repeat(65) }, "bad_request_tag"], [{ ...good, requestTag: 12345678 }, "bad_request_tag"],
      [{ ...good, requestTag: null }, "bad_request_tag"],
    ]) {
      const res = await put(main, "VALID_svc", token, body);
      assert.deepEqual(errorOf(res), [400, error], `${token} ${JSON.stringify(body)}`);
    }
  }
  assert.deepEqual(errorOf(await put(main, "a/b", "operator", good)), [404, "not_found"]);
  assert.deepEqual(errorOf(await put(main, "..", "operator", good)), [404, "not_found"]);
  assert.deepEqual(errorOf(await put(main, "bad!id", "operator", good)), [400, "bad_id"]);
  assert.equal(await row(main, "VALID_svc"), null);
  assert.deepEqual(await logOf(main, "VALID_svc"), []);
});

test("operator list and GET show D1 rows and secret-only ids with usable, never a key, ciphertext or full hash", async () => {
  const shadowKey = newKey();
  await device(main, "SECRET_shadow", "service", SECRET.SECRET_shadow.key);
  assert.equal((await put(main, "SECRET_shadow", "operator", { key: shadowKey, beaconPath: PATH })).status, 200);
  const listed = await call(main, "GET", "/v1/relay-policies", { token: "operator" });
  assert.equal(listed.status, 200);
  const ids = listed.json.policies.map((p) => p.id);
  assert.deepEqual(ids, [...ids].sort(), "sorted by id");
  assert.equal(new Set(ids).size, ids.length, "an id with a D1 row and a secret entry is listed once");
  for (const policy of listed.json.policies) assert.deepEqual(Object.keys(policy).sort(), POLICY_FIELDS);
  const byId = Object.fromEntries(listed.json.policies.map((p) => [p.id, p]));
  assert.deepEqual(byId.SECRET_dev, {
    id: "SECRET_dev", beaconPath: "/api/v1/auth/relay-proof", source: "secret", keySha12: null, requestTag: null,
    scope: null, createdAt: null, revokedAt: null, usable: true,
  });
  assert.equal(byId.SECRET_bad.source, "secret", "a malformed secret entry still exists for create-only");
  assert.equal(byId.SECRET_bad.usable, false);
  assert.equal(byId.SECRET_shadow.source, "d1");
  assert.equal(byId.SECRET_shadow.usable, true);
  assert.equal(byId.SECRET_shadow.keySha12, sha(shadowKey).slice(0, 12));
  assert.equal(byId.CENTRAL_svc.scope, "central");
  assert.equal(byId.CENTRAL_svc.usable, true);
  assert.equal((await call(main, "GET", "/v1/relay-policies/SECRET_shadow", { token: "operator" })).json.policy.source, "d1");
  assert.deepEqual(errorOf(await call(main, "GET", "/v1/relay-policies/NOTHING_here", { token: "operator" })), [404, "no_policy"]);
  // D1 wins over the secret: the shadowing row's key is the one /go checks
  assert.deepEqual(errorOf(await go(main, "SECRET_shadow")), [502, "relay_unverified"]);
  beacons.get("https://secret-shadow.example").key = shadowKey;
  assert.equal((await go(main, "SECRET_shadow")).status, 302);
});

test("the central reads one id only: exists and source, plus tag and keySha12 of its own row; no list", async () => {
  const one = async (id) => {
    const res = await call(main, "GET", `/v1/relay-policies/${id}`, { token: "central" });
    assert.equal(res.status, 200);
    return res.json;
  };
  const central = await row(main, "CENTRAL_svc");
  assert.deepEqual(await one("CENTRAL_svc"), {
    ok: true, id: "CENTRAL_svc", exists: true, source: "d1", requestTag: central.request_tag, keySha12: central.key_sha256.slice(0, 12),
  });
  assert.deepEqual(await one("OPROW_svc"), { ok: true, id: "OPROW_svc", exists: true, source: "d1" }, "an operator row shows no tag or hash");
  assert.deepEqual(await one("SECRET_dev"), { ok: true, id: "SECRET_dev", exists: true, source: "secret" });
  assert.deepEqual(await one("NOTHING_here"), { ok: true, id: "NOTHING_here", exists: false, source: null });
  assert.deepEqual(errorOf(await call(main, "GET", "/v1/relay-policies", { token: "central" })), [403, "forbidden_scope"]);
});

test("operator DELETE writes a tombstone that blocks the secret fallback", async () => {
  await device(main, "SECRET_tomb", "service", SECRET.SECRET_tomb.key);
  assert.equal((await go(main, "SECRET_tomb")).status, 302, "relays from the old secret first");
  const revoked = await call(main, "DELETE", "/v1/relay-policies/SECRET_tomb", { token: "operator" });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.json.revoked, true);
  assert.equal(revoked.json.policy.source, "d1");
  assert.equal(revoked.json.policy.beaconPath, PATH);
  assert.equal(revoked.json.policy.keySha12, null, "the secret's key hash is never shown");
  assert.ok(revoked.json.policy.revokedAt);
  assert.equal(revoked.json.policy.createdAt, revoked.json.policy.revokedAt, "createdAt is when the tombstone was written");
  assert.equal(revoked.json.policy.usable, false);
  const failed = await go(main, "SECRET_tomb");
  assert.deepEqual(errorOf(failed), [503, "relay_unconfigured"]);
  assert.equal(failed.headers.get("location"), null);

  const repeat = await call(main, "DELETE", "/v1/relay-policies/SECRET_tomb", { token: "operator" });
  assert.equal(repeat.json.revoked, false);
  assert.equal(repeat.json.policy.revokedAt, revoked.json.policy.revokedAt);
  assert.deepEqual((await logOf(main, "SECRET_tomb")).map((r) => [r.action, r.scope, r.beacon_path, r.key_sha12]), [["revoke", "operator", PATH, null]]);

  // a D1 row: the ciphertext is wiped, the hash stays for the list
  const key = newKey();
  await device(main, "TOMB_svc", "service", key);
  const requestTag = tag();
  assert.equal((await put(main, "TOMB_svc", "central", { key, beaconPath: PATH, requestTag })).status, 200);
  assert.equal((await call(main, "DELETE", "/v1/relay-policies/TOMB_svc", { token: "operator" })).json.revoked, true);
  const stored = await row(main, "TOMB_svc");
  assert.deepEqual([stored.key_ct, stored.key_iv, stored.key_sha256, stored.scope, stored.request_tag], ["", "", sha(key), "operator", null]);
  assert.equal(stored.created_at, stored.revoked_at);
  assert.deepEqual((await logOf(main, "TOMB_svc")).map((r) => [r.action, r.scope, r.beacon_path, r.key_sha12]),
    [["create", "central", PATH, sha(key).slice(0, 12)], ["revoke", "operator", PATH, sha(key).slice(0, 12)]],
    "the revoke row takes beacon path and hash from the row it replaces");
  assert.deepEqual(errorOf(await go(main, "TOMB_svc")), [503, "relay_unconfigured"]);
  // the central can neither undo nor recreate it
  assert.deepEqual(errorOf(await call(main, "DELETE", `/v1/relay-policies/TOMB_svc?requestTag=${requestTag}`, { token: "central" })), [404, "no_policy"]);
  assert.deepEqual(errorOf(await put(main, "TOMB_svc", "central", { key, beaconPath: PATH, requestTag })), [409, "policy_exists"]);
  assert.deepEqual(errorOf(await call(main, "DELETE", "/v1/relay-policies/NOTHING_here", { token: "operator" })), [404, "no_policy"]);
  assert.equal(await row(main, "NOTHING_here"), null);
});

test("central DELETE removes only the active row it created with that tag (compensation)", async () => {
  const key = newKey();
  const requestTag = tag();
  await device(main, "COMP_svc", "service", key);
  assert.equal((await put(main, "COMP_svc", "central", { key, beaconPath: PATH, requestTag })).status, 200);
  const opTag = tag();
  await device(main, "COMP_op", "service", null);
  assert.equal((await put(main, "COMP_op", "operator", { key: newKey(), beaconPath: PATH, requestTag: opTag })).status, 200);
  for (const path of [
    "/v1/relay-policies/COMP_svc", `/v1/relay-policies/COMP_svc?requestTag=${tag()}`, "/v1/relay-policies/COMP_svc?requestTag=short",
    `/v1/relay-policies/COMP_svc?requesttag=${requestTag}`, `/v1/relay-policies/COMP_op?requestTag=${opTag}`,
    `/v1/relay-policies/SECRET_dev?requestTag=${requestTag}`, `/v1/relay-policies/NOTHING_here?requestTag=${requestTag}`,
  ]) {
    assert.deepEqual(errorOf(await call(main, "DELETE", path, { token: "central" })), [404, "no_policy"], path);
  }
  assert.ok(await row(main, "COMP_svc"));
  assert.ok(await row(main, "COMP_op"));

  const removed = await call(main, "DELETE", `/v1/relay-policies/COMP_svc?requestTag=${requestTag}`, { token: "central" });
  assert.deepEqual([removed.status, removed.json], [200, { ok: true, deleted: true }]);
  assert.equal(await row(main, "COMP_svc"), null);
  assert.deepEqual(errorOf(await go(main, "COMP_svc")), [503, "relay_unconfigured"]);
  assert.deepEqual(errorOf(await call(main, "DELETE", `/v1/relay-policies/COMP_svc?requestTag=${requestTag}`, { token: "central" })), [404, "no_policy"]);
  assert.deepEqual((await logOf(main, "COMP_svc")).map((r) => [r.action, r.scope, r.request_tag, r.key_sha12]),
    [["create", "central", requestTag, sha(key).slice(0, 12)], ["compensate", "central", requestTag, sha(key).slice(0, 12)]]);
  // after compensation the id is free again
  assert.equal((await put(main, "COMP_svc", "central", { key, beaconPath: PATH, requestTag })).json.created, true);

  // only within 15 minutes of the central's create: an old row cannot be deleted and recreated with another key
  const age = (minutes) => main.db.prepare("UPDATE relay_policies SET created_at = ? WHERE id = 'COMP_svc'").bind(Date.now() - minutes * 60000).run();
  await age(16);
  assert.deepEqual(errorOf(await call(main, "DELETE", `/v1/relay-policies/COMP_svc?requestTag=${requestTag}`, { token: "central" })), [404, "no_policy"]);
  assert.ok(await row(main, "COMP_svc"));
  assert.deepEqual(errorOf(await put(main, "COMP_svc", "central", { key: newKey(), beaconPath: PATH, requestTag })), [409, "policy_exists"]);
  await age(14);
  assert.equal((await call(main, "DELETE", `/v1/relay-policies/COMP_svc?requestTag=${requestTag}`, { token: "central" })).status, 200);
  assert.equal((await logOf(main, "COMP_svc")).filter((r) => r.action === "compensate").length, 2);
});

test("a lost-answer retry gets its 200 before the registry check, and an unreadable row answers 409 policy_unusable", async () => {
  const key = newKey();
  const requestTag = tag();
  await device(main, "RETRY_svc", "service", key);
  const first = await put(main, "RETRY_svc", "central", { key, beaconPath: PATH, requestTag });
  assert.equal(first.status, 200);
  // a keeper re-publishes the row without the service kind, then the row disappears
  await device(main, "RETRY_svc", "device", key);
  const kept = await put(main, "RETRY_svc", "central", { key, beaconPath: PATH, requestTag });
  assert.deepEqual([kept.status, kept.json.created], [200, false]);
  await call(main, "DELETE", "/v1/devices/RETRY_svc", { token: "registry" });
  assert.equal((await put(main, "RETRY_svc", "central", { key, beaconPath: PATH, requestTag })).status, 200);
  // the stored ciphertext no longer opens (as after a KEK change): never 200, and the operator sees usable:false
  await main.db.prepare("UPDATE relay_policies SET key_ct = ? WHERE id = 'RETRY_svc'").bind(Buffer.alloc(80, 7).toString("base64")).run();
  assert.deepEqual(errorOf(await put(main, "RETRY_svc", "central", { key, beaconPath: PATH, requestTag })), [409, "policy_unusable"]);
  assert.equal((await call(main, "GET", "/v1/relay-policies/RETRY_svc", { token: "operator" })).json.policy.usable, false);
  assert.equal((await logOf(main, "RETRY_svc")).length, 1);
});

test("keys at rest are AES-GCM under MZOK_POLICY_KEK with the id as AAD and a fresh IV per write", async () => {
  const key = newKey();
  await device(main, "REST_a", "service", key);
  await device(main, "REST_b", "service", newKey());
  assert.equal((await put(main, "REST_a", "operator", { key, beaconPath: PATH })).status, 200);
  const first = await row(main, "REST_a");
  assert.equal((await put(main, "REST_a", "operator", { key, beaconPath: PATH })).status, 200);
  const second = await row(main, "REST_a");
  assert.notEqual(first.key_iv, second.key_iv);
  assert.notEqual(first.key_ct, second.key_ct);
  assert.equal(second.key_sha256, sha(key));
  assert.equal(Buffer.from(second.key_iv, "base64").length, 12);
  assert.equal(Buffer.from(second.key_ct, "base64").length, key.length + 16);
  for (const value of Object.values(second)) assert.equal(String(value).includes(key), false);

  const kek = await webcrypto.subtle.importKey("raw", Buffer.from(KEK, "base64"), "AES-GCM", false, ["decrypt"]);
  const open = (id) => webcrypto.subtle.decrypt(
    { name: "AES-GCM", iv: Buffer.from(second.key_iv, "base64"), additionalData: Buffer.from(id) }, kek, Buffer.from(second.key_ct, "base64"));
  assert.equal(Buffer.from(await open("REST_a")).toString(), key);
  await assert.rejects(open("REST_b"), "the id is bound as additional data");

  // a ciphertext moved to another id does not open there: /go fails closed instead of using it
  assert.equal((await put(main, "REST_b", "operator", { key: newKey(), beaconPath: PATH })).status, 200);
  await main.db.prepare("UPDATE relay_policies SET key_ct = ?, key_iv = ? WHERE id = 'REST_b'").bind(second.key_ct, second.key_iv).run();
  beacons.get("https://rest-b.example").key = key;
  assert.deepEqual(errorOf(await go(main, "REST_b")), [503, "relay_unconfigured"]);
  assert.equal((await go(main, "REST_a")).status, 302);
  const logText = JSON.stringify((await main.db.prepare("SELECT * FROM relay_policy_log").all()).results);
  for (const k of keys) assert.equal(logText.includes(k) || logText.includes(sha(k)), false);
});

test("a missing or malformed MZOK_POLICY_KEK closes the policy routes and fails /go closed for D1 rows only", async (t) => {
  t.mock.method(console, "error", () => {});
  const untouched = { prepare: () => assert.fail("no database access before the key store check") };
  for (const kek of [undefined, "", "not base64 at all", hex(), randomBytes(16).toString("base64"), randomBytes(32).toString("base64url"),
    randomBytes(48).toString("base64")]) {
    const env = { ...mainBindings(), MZOK_POLICY_KEK: kek, DB: untouched };
    delete env.MZOK_RELAY_POLICIES;
    for (const [method, path, token, status, error] of [
      ["GET", "/v1/relay-policies", "operator", 503, "policy_store_unconfigured"],
      ["GET", "/v1/relay-policies/X_kek", "central", 503, "policy_store_unconfigured"],
      ["PUT", "/v1/relay-policies/X_kek", "operator", 503, "policy_store_unconfigured"],
      ["DELETE", "/v1/relay-policies/X_kek", "operator", 503, "policy_store_unconfigured"],
      ["GET", "/v1/relay-policies", "registry", 403, "forbidden_scope"],
      ["GET", "/v1/relay-policies", "wrong-token", 401, "unauthorized"],
    ]) {
      const res = await worker.fetch(new Request(BASE + path, {
        method, headers: { authorization: `Bearer ${TOKENS[token] ?? token}` }, body: method === "PUT" ? JSON.stringify({ key: hex(), beaconPath: PATH }) : undefined,
      }), env);
      assert.deepEqual([res.status, (await res.json()).error], [status, error], `${JSON.stringify(kek)} ${method} ${path} ${token}`);
    }
  }

  // a real D1 with one stored row: without the KEK that id fails closed, a secret-only id still relays
  const keylessBindings = mainBindings();
  delete keylessBindings.MZOK_POLICY_KEK;
  const keyless = await runtime({ bindings: keylessBindings });
  try {
    const stored = newKey();
    await device(keyless, "KEYLESS_svc", "service", stored);
    await device(keyless, "SECRET_svc", "service", SECRET.SECRET_svc.key);
    const iv = randomBytes(12);
    const kek = await webcrypto.subtle.importKey("raw", Buffer.from(KEK, "base64"), "AES-GCM", false, ["encrypt"]);
    const ct = await webcrypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: Buffer.from("KEYLESS_svc") }, kek, Buffer.from(stored));
    await keyless.db.prepare(`INSERT INTO relay_policies (id, key_ct, key_iv, key_sha256, beacon_path, request_tag, scope, created_at, revoked_at)
      VALUES ('KEYLESS_svc', ?, ?, ?, ?, NULL, 'operator', 0, NULL)`).bind(Buffer.from(ct).toString("base64"), iv.toString("base64"), sha(stored), PATH).run();
    assert.deepEqual(errorOf(await go(keyless, "KEYLESS_svc")), [503, "relay_unconfigured"]);
    assert.equal((await go(keyless, "SECRET_svc")).status, 302);
    assert.deepEqual(errorOf(await call(keyless, "GET", "/v1/relay-policies", { token: "operator" })), [503, "policy_store_unconfigured"]);
  } finally {
    await keyless.mf.dispose();
  }
});

test("equal tokens close only the policy routes and the central/operator scopes; keepers keep working", async () => {
  const keeperBody = { url: "https://keeper.trycloudflare.com" };
  for (const [a, b] of [["MZOK_TOKEN", "MZOK_CENTRAL_TOKEN"], ["MZOK_TOKEN", "MZOK_OPERATOR_TOKEN"], ["MZOK_CENTRAL_TOKEN", "MZOK_OPERATOR_TOKEN"]]) {
    const bindings = mainBindings();
    bindings[b] = bindings[a];
    const rt = await runtime({ bindings });
    try {
      const registry = bindings.MZOK_TOKEN;
      const others = [bindings.MZOK_CENTRAL_TOKEN, bindings.MZOK_OPERATOR_TOKEN].filter((v) => v !== registry);
      // the keeper and the admin page: unchanged, also when MZOK_TOKEN is the duplicated value
      assert.equal((await call(rt, "PUT", "/v1/devices/KEEPER_x", { token: registry, body: keeperBody })).status, 200, `${a}=${b} keeper PUT`);
      assert.equal((await call(rt, "GET", "/v1/devices", { token: registry })).status, 200);
      assert.equal((await call(rt, "GET", "/v1/devices/KEEPER_x", { token: registry })).status, 200);
      assert.deepEqual(errorOf(await call(rt, "GET", "/v1/devices", { token: "not-a-known-token" })), [401, "unauthorized"]);
      // the central and operator scopes fail closed wherever they are used
      for (const value of others) {
        assert.deepEqual(errorOf(await call(rt, "GET", "/v1/devices/KEEPER_x", { token: value })), [500, "misconfigured"], `${a}=${b}`);
      }
      // every policy route is closed, whoever calls
      for (const token of [registry, ...others, "not-a-known-token", null]) {
        for (const [method, path] of [["GET", "/v1/relay-policies"], ["GET", "/v1/relay-policies/KEEPER_x"], ["PUT", "/v1/relay-policies/KEEPER_x"],
          ["DELETE", "/v1/relay-policies/KEEPER_x"]]) {
          const res = await call(rt, method, path, { token, body: method === "PUT" ? { key: newKey(), beaconPath: PATH } : undefined });
          assert.deepEqual(errorOf(res), [500, "misconfigured"], `${a}=${b} ${method} ${path}`);
        }
      }
      assert.deepEqual(await tableNames(rt.db), ["relay_policies", "relay_policy_log"]);
      assert.equal((await rt.db.prepare("SELECT count(*) AS n FROM relay_policies").first()).n, 0);
      for (const [path, status] of [["/v1/health", 200], ["/api/help", 200], ["/go/KEEPER_x/", 503]]) {
        assert.equal((await call(rt, "GET", path)).status, status, "public routes are unaffected");
      }
    } finally {
      await rt.mf.dispose();
    }
  }
});

test("the misconfigured answer is logged without token values", async (t) => {
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args.map(String).join(" ")));
  const env = { ...mainBindings(), MZOK_OPERATOR_TOKEN: TOKENS.central, DB: { prepare: () => assert.fail("no database access") } };
  for (const token of [TOKENS.central, TOKENS.registry, null]) {
    const res = await worker.fetch(new Request(`${BASE}/v1/relay-policies`, { headers: token ? { authorization: `Bearer ${token}` } : {} }), env);
    assert.deepEqual([res.status, (await res.json()).error], [500, "misconfigured"]);
  }
  assert.equal(logged.length, 3);
  for (const line of logged) for (const value of [...Object.values(TOKENS), KEK]) assert.equal(line.includes(value), false);
});

test("empty and whitespace-only token bindings count as unset, never as equal tokens", async () => {
  const db = {
    prepare: (sql) => ({ all: async () => ({ results: sql.startsWith("PRAGMA") ? [{ name: "kind" }] : [] }) }),
    batch: async () => [],
  };
  const ask = (env, path, token) => worker.fetch(new Request(BASE + path, { headers: token ? { authorization: `Bearer ${token}` } : {} }), { ...env, DB: db });
  for (const blank of ["", " ", "   ", "\t", "\n", " \r\n "]) {
    const env = { ...mainBindings(), MZOK_CENTRAL_TOKEN: blank, MZOK_OPERATOR_TOKEN: blank };
    assert.equal((await ask(env, "/v1/devices", TOKENS.registry)).status, 200, JSON.stringify(blank));
    const policy = await ask(env, "/v1/relay-policies", TOKENS.registry);
    assert.deepEqual([policy.status, (await policy.json()).error], [403, "forbidden_scope"], "no conflict between two blank bindings");
    assert.equal((await ask(env, "/v1/relay-policies", TOKENS.central)).status, 401);
    const noRegistry = { ...mainBindings(), MZOK_TOKEN: blank };
    assert.equal((await ask(noRegistry, "/v1/devices", TOKENS.registry)).status, 401, "a blank MZOK_TOKEN opens nothing");
    assert.equal((await ask(noRegistry, "/v1/relay-policies", TOKENS.operator)).status, 200, "the operator scope is unaffected");
  }
});

test("runtime creation gives the migration's schema, and only authenticated policy routes create it", async () => {
  const before = await runtime({ bindings: mainBindings(), migrations: ALL.slice(0, 3) });
  try {
    assert.deepEqual(await tableNames(before.db), []);
    await device(before, "SECRET_svc", "service", SECRET.SECRET_svc.key);
    for (const [method, path, token, status] of [
      ["GET", "/go/SECRET_svc/", null, 302], ["GET", "/go/missing/", null, 404], ["GET", "/v1/health", null, 200], ["GET", "/api/help", null, 200],
      ["GET", "/v1/relay-policies", null, 401], ["GET", "/v1/relay-policies", "registry", 403], ["PUT", "/v1/relay-policies/x", "registry", 403],
      ["GET", "/v1/devices", "registry", 200], ["GET", "/v1/devices/SECRET_svc", "central", 200],
    ]) {
      assert.equal((await call(before, method, path, { token, body: method === "PUT" ? {} : undefined })).status, status, `${method} ${path}`);
      assert.deepEqual(await tableNames(before.db), [], `${method} ${path} must not create the policy tables`);
    }
    assert.equal((await call(before, "GET", "/v1/relay-policies", { token: "operator" })).status, 200);
    assert.deepEqual(await tableNames(before.db), ["relay_policies", "relay_policy_log"]);
    const runtimeSchema = await schemaOf(before.db);
    assert.deepEqual(runtimeSchema, await schemaOf(main.db));
    // applying 0004 afterwards (as `wrangler d1 migrations apply` would) changes nothing
    await migrate(before.db, "0004_relay_policies.sql");
    assert.deepEqual(await schemaOf(before.db), runtimeSchema);
    assert.match(runtimeSchema.relay_policies.master.find((r) => r.type === "table").sql, /^CREATE TABLE relay_policies \(/);
  } finally {
    await before.mf.dispose();
  }
});

test("policy store creation is one batch per database binding and retries after a failure", async (t) => {
  t.mock.method(console, "error", () => {});
  const store = (failFirst) => {
    let failing = failFirst;
    const db = {
      batches: 0,
      prepare: (sql) => (sql.startsWith("CREATE TABLE IF NOT EXISTS") ? { sql } : { all: async () => ({ results: [] }) }),
      async batch(statements) {
        assert.deepEqual(statements.map((st) => st.sql.match(/^CREATE TABLE IF NOT EXISTS (\w+)/)[1]), ["relay_policies", "relay_policy_log"]);
        db.batches++;
        await new Promise((r) => setTimeout(r, 5));
        if (failing) { failing = false; throw new Error("D1_ERROR: second CREATE failed"); }
        return [];
      },
    };
    return db;
  };
  const env = mainBindings();
  delete env.MZOK_RELAY_POLICIES;
  const list = (db) => worker.fetch(new Request(`${BASE}/v1/relay-policies`, { headers: { authorization: `Bearer ${TOKENS.operator}` } }), { ...env, DB: db });
  const db = store(false);
  for (const res of [...await Promise.all(Array.from({ length: 8 }, () => list(db))), await list(db)]) assert.equal(res.status, 200);
  assert.equal(db.batches, 1, "one batch, shared by concurrent requests");
  const flaky = store(true);
  assert.equal((await list(flaky)).status, 500);
  assert.equal((await list(flaky)).status, 200);
  assert.equal(flaky.batches, 2, "a failed attempt is not cached: the next request runs the batch again");
});

test("a store left half-created (only relay_policies) is completed by the next policy request", async () => {
  const half = await runtime({ bindings: mainBindings(), migrations: ALL.slice(0, 3) });
  try {
    const sql = await readFile(new URL("../migrations/0004_relay_policies.sql", import.meta.url), "utf8");
    const [first] = sql.replace(/--.*$/gm, "").split(";").filter((st) => st.trim());
    await half.db.prepare(first).run();
    assert.deepEqual(await tableNames(half.db), ["relay_policies"]);
    assert.equal((await call(half, "GET", "/v1/relay-policies", { token: "operator" })).status, 200);
    assert.deepEqual(await tableNames(half.db), ["relay_policies", "relay_policy_log"]);
    assert.deepEqual(await schemaOf(half.db), await schemaOf(main.db));
    await device(half, "HALF_svc", "service", null);
    assert.equal((await put(half, "HALF_svc", "operator", { key: newKey(), beaconPath: PATH })).status, 200);
    assert.equal((await logOf(half, "HALF_svc")).length, 1);
  } finally {
    await half.mf.dispose();
  }
});

test("an unreadable MZOK_RELAY_POLICIES closes the policy routes; /go treats it as no secret policy, as 0.4.2 did", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("no beacon request expected"));
  const untouched = { prepare: () => assert.fail("no database access before the secret check") };
  for (const secret of ["{", "[]", "null", '"text"', "42", "", "{\"a\":1"]) {
    const env = { ...mainBindings(), MZOK_RELAY_POLICIES: secret, DB: untouched };
    for (const [method, path, token] of [
      ["GET", "/v1/relay-policies", "operator"], ["GET", "/v1/relay-policies/SECRET_svc", "operator"], ["GET", "/v1/relay-policies/SECRET_svc", "central"],
      ["PUT", "/v1/relay-policies/SECRET_svc", "operator"], ["PUT", "/v1/relay-policies/SECRET_svc", "central"],
      ["DELETE", "/v1/relay-policies/SECRET_svc", "operator"], ["DELETE", "/v1/relay-policies/SECRET_svc?requestTag=abcdefgh", "central"],
    ]) {
      const res = await worker.fetch(new Request(BASE + path, {
        method, headers: { authorization: `Bearer ${TOKENS[token]}` },
        body: method === "PUT" ? JSON.stringify({ key: hex(), beaconPath: PATH, requestTag: tag() }) : undefined,
      }), env);
      assert.deepEqual([res.status, (await res.json()).error], [503, "policy_secret_unreadable"], `${JSON.stringify(secret)} ${token} ${method} ${path}`);
    }
    const relay = await worker.fetch(new Request(`${BASE}/go/SECRET_svc/cb?code=c`), {
      ...env, DB: { prepare: () => ({ bind: () => ({ first: async () => ({ url: "https://secret-svc.example", policy_id: null }) }) }) },
    });
    assert.deepEqual([relay.status, (await relay.json()).error, relay.headers.get("location")], [503, "relay_unconfigured", null]);
  }
});

test("/go reads device and policy in one named-column statement, then falls back to the 0.4.2 query when the table is missing or stale", async (t) => {
  const key = SECRET.SECRET_svc.key;
  const origin = "https://fallback.example";
  t.mock.method(globalThis, "fetch", async (url) => {
    const parsed = new URL(url);
    const mac = createHmac("sha256", key).update(`${parsed.searchParams.get("n")}|${parsed.origin}`).digest("hex");
    return new Response(JSON.stringify({ mac }), { headers: { "content-type": "application/json" } });
  });
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args.map(String).join(" ")));
  const env = (first) => {
    const prepared = [];
    return {
      prepared,
      env: { MZOK_RELAY_POLICIES: JSON.stringify({ SECRET_svc: SECRET.SECRET_svc }), DB: { prepare: (sql) => { prepared.push(sql); return { bind: () => ({ first: () => first(sql) }) }; } } },
    };
  };
  const relay = (e) => worker.fetch(new Request(`${BASE}/go/SECRET_svc/cb?code=c`), e);

  const joined = env(async () => ({ url: origin, policy_id: null, key_ct: null, key_iv: null, beacon_path: null, revoked_at: null }));
  const ok = await relay(joined.env);
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.get("location"), `${origin}/cb?code=c`);
  assert.equal(joined.prepared.length, 1);
  assert.match(joined.prepared[0], /FROM devices AS d LEFT JOIN relay_policies AS p/);
  assert.doesNotMatch(joined.prepared[0], /\*/);

  for (const error of [
    new Error("D1_ERROR: no such table: relay_policies: SQLITE_ERROR"),
    Object.assign(new Error("D1_ERROR"), { cause: new Error("No such table: relay_policies") }),
    new Error("D1_ERROR: no such column: p.key_sha256: SQLITE_ERROR"),
  ]) {
    const missing = env(async (sql) => { if (sql.includes("relay_policies")) throw error; return { url: origin }; });
    const fallback = await relay(missing.env);
    assert.equal(fallback.status, 302);
    assert.deepEqual(missing.prepared.slice(1), ["SELECT * FROM devices WHERE id = ?"]);
  }
  assert.equal(logged.length, 1, "the fallback is logged once per isolate");
  assert.equal(/SECRET_svc|code|fallback\.example/.test(logged[0]), false, "without values");
  const broken = env(async () => { throw new Error("D1_ERROR: storage unavailable"); });
  const failed = await relay(broken.env);
  assert.deepEqual([failed.status, (await failed.json()).error], [500, "internal"]);
  assert.equal(broken.prepared.length, 1, "other errors do not fall back");
});

test("/go on a 0.4.2 schema (no policy tables) answers as 0.4.2 and leaves the schema alone", async () => {
  const legacy = await runtime({ bindings: mainBindings(), migrations: ALL.slice(0, 2) });
  try {
    const seed = (id, url) => legacy.db.prepare("INSERT INTO devices (id, url, updated_at) VALUES (?, ?, ?)").bind(id, url, 1700000000000).run();
    await seed("SECRET_svc", "https://secret-svc.example");
    await seed("PLAIN_svc", "https://plain.example");
    const columns = async () => (await legacy.db.prepare("PRAGMA table_info(devices)").all()).results.map((c) => c.name);
    const schema = { tables: await tableNames(legacy.db), columns: await columns() };
    const relayed = await go(legacy, "SECRET_svc");
    assert.equal(relayed.status, 302);
    assert.equal(relayed.headers.get("location"), "https://secret-svc.example/app/auth/callback?code=c&state=s");
    assert.deepEqual(errorOf(await go(legacy, "PLAIN_svc")), [503, "relay_unconfigured"]);
    assert.deepEqual(errorOf(await go(legacy, "missing")), [404, "no_device"]);
    assert.deepEqual({ tables: await tableNames(legacy.db), columns: await columns() }, schema);
  } finally {
    await legacy.mf.dispose();
  }
});

test("/go from a D1 policy keeps 0.4.2's answer: exact Location, no-store, no-referrer, empty body; HEAD too", async () => {
  const key = newKey();
  await device(main, "HEADERS_svc", "service", key);
  assert.equal((await put(main, "HEADERS_svc", "central", { key, beaconPath: PATH, requestTag: tag() })).status, 200);
  for (const method of ["GET", "HEAD"]) {
    const res = await main.mf.dispatchFetch(`${BASE}/go/HEADERS_svc/app//x/auth/callback?code=private&state=a%20b&state=c`, { method, redirect: "manual" });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "https://headers-svc.example/app//x/auth/callback?code=private&state=a%20b&state=c");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(res.headers.get("vary"), "Origin");
    assert.equal(await res.text(), "");
  }
  beacons.get("https://headers-svc.example").key = newKey();
  const res = await main.mf.dispatchFetch(`${BASE}/go/HEADERS_svc/cb?code=private`, { redirect: "manual" });
  assert.equal(res.status, 502);
  assert.equal(res.headers.get("location"), null);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.equal((await res.text()).includes("private"), false);
});

test("help documents the policy routes, the scopes and every new code at 0.5.0", async () => {
  const md = await (await main.mf.dispatchFetch(`${BASE}/api/help`)).text();
  answers.push(md);
  assert.ok(md.includes("`0.5.0`"));
  for (const text of ["PUT /v1/relay-policies/{id}", "GET /v1/relay-policies", "GET /v1/relay-policies/{id}", "DELETE /v1/relay-policies/{id}",
    "MZOK_TOKEN", "MZOK_CENTRAL_TOKEN", "MZOK_OPERATOR_TOKEN", "MZOK_POLICY_KEK", "requestTag", "tombstone", "create-only"]) {
    assert.ok(md.includes(text), text);
  }
  for (const code of ["forbidden_scope", "misconfigured", "policy_store_unconfigured", "policy_secret_unreadable", "policy_unusable",
    "policy_exists", "not_a_service", "no_policy",
    "bad_body", "bad_key", "bad_beacon_path", "bad_request_tag", "relay_unconfigured"]) {
    assert.ok(md.includes(`\`${code}\``), code);
  }
  assert.equal((await call(main, "GET", "/v1/health")).json.version, "0.5.0");
});

test("no answer in this file carried a key, its full SHA-256 or a stored ciphertext", async () => {
  const stored = (await main.db.prepare("SELECT key_ct FROM relay_policies WHERE key_ct != ''").all()).results.map((r) => r.key_ct);
  assert.ok(answers.length > 100 && keys.size > 20 && stored.length > 5);
  const text = answers.join("\n");
  for (const key of keys) {
    assert.equal(text.includes(key), false, "a key appeared in an answer");
    assert.equal(text.includes(sha(key)), false, "a full key hash appeared in an answer");
  }
  for (const ct of stored) assert.equal(text.includes(ct), false, "a ciphertext appeared in an answer");
  assert.equal(text.includes(KEK), false);
});
