// 0.5.0 against 0.4.2 on the live shape: D1 from 0001 + 0002 only (kind added at runtime, no relay tables) and only
// the live bindings. 0.4.2 is git 9f02472, the commit of the running Worker's modules. Loopback only: beacon fetches
// are answered in-process.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHmac, randomBytes } from "node:crypto";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const LIVE_042 = "9f02472";
const NEW = fileURLToPath(new URL("../", import.meta.url));
const MIGRATIONS = new URL("../migrations/", import.meta.url);
const BASE = "https://mzok.goback.workers.dev";
const PAGE = "https://gbox3d.github.io";
const TOKEN = `registry-${randomBytes(8).toString("hex")}`;
const PATH = "/auth/relay-proof";
const hex = () => randomBytes(32).toString("hex");
const SECRET = {
  GB_ai_3090_210: { key: hex(), beaconPath: "/api/v1/auth/relay-proof" },
  "oni-label": { key: hex(), beaconPath: PATH },
  GB_DGX01_district: { key: hex(), beaconPath: PATH },
};
const originOf = (id) => `https://${id.toLowerCase().replace(/_/g, "-")}.example`;
const beacons = new Map();
// Each test starts with every beacon signing with its secret entry's key.
const resetBeacons = () => {
  beacons.clear();
  for (const [id, p] of Object.entries(SECRET)) beacons.set(originOf(id), { key: p.key, path: p.beaconPath });
};
let scratch;
let OLD;

before(async () => {
  scratch = await mkdtemp(join(tmpdir(), "mzok-compat-"));
  OLD = join(scratch, "v042");
  await mkdir(join(OLD, "src"), { recursive: true });
  const repo = execFileSync("git", ["-C", NEW, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  for (const name of ["index.js", "help.js"]) {
    const source = execFileSync("git", ["-C", repo, "show", `${LIVE_042}:apps/worker/src/${name}`], { encoding: "utf8" });
    await writeFile(join(OLD, "src", name), source);
  }
  assert.match(await readFile(join(OLD, "src", "index.js"), "utf8"), /const VERSION = "0\.4\.2";/);
});

after(() => rm(scratch, { recursive: true, force: true }));

function beacon(request) {
  const url = new URL(request.url);
  const entry = beacons.get(url.origin);
  if (!entry || url.pathname !== entry.path) return new Response("no route", { status: 404 });
  const mac = createHmac("sha256", entry.key).update(`${url.searchParams.get("n")}|${url.origin}`).digest("hex");
  return new Response(JSON.stringify({ mac }), { headers: { "content-type": "application/json" } });
}

async function runtime(root, bindings, persist) {
  const names = (await readdir(join(root, "src"))).filter((n) => n.endsWith(".js"));
  names.sort((a, b) => (a === "index.js" ? -1 : b === "index.js" ? 1 : a.localeCompare(b)));
  const mf = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: root,
    modules: names.map((n) => ({ type: "ESModule", path: join(root, "src", n) })),
    compatibilityDate: "2026-09-01",
    d1Databases: ["DB"],
    bindings,
    outboundService: beacon,
    ...(persist ? { resourcePersistencePath: persist } : {}),
  }));
  return { mf, db: await mf.getD1Database("DB") };
}

async function apply(db, name) {
  const sql = await readFile(new URL(name, MIGRATIONS), "utf8");
  for (const statement of sql.replace(/--.*$/gm, "").split(";")) if (statement.trim()) await db.prepare(statement).run();
}

// The suspected live D1: 0001 + 0002, no kind column, no relay tables, the three relayed ids and three plain records.
async function liveSchema(db) {
  for (const name of ["0001_init.sql", "0002_simplify.sql"]) await apply(db, name);
  for (const [id, url] of [
    ...Object.keys(SECRET).map((id) => [id, originOf(id)]),
    ["plain-dev", "https://plain-dev.example"], ["http-dev", "http://http-dev.example"], ["path-dev", "https://path-dev.example/base"],
  ]) {
    await db.prepare("INSERT INTO devices (id, url, updated_at) VALUES (?, ?, 1700000000000)").bind(id, url).run();
  }
}

const relayTables = async (db) =>
  (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'relay_%' ORDER BY name").all()).results.map((r) => r.name);

const HEADERS = ["content-type", "cache-control", "referrer-policy", "vary", "location", "access-control-allow-origin",
  "access-control-allow-methods", "access-control-allow-headers", "access-control-max-age"];

async function snap(rt, [method, url, init = {}]) {
  const res = await rt.mf.dispatchFetch(url, { method, redirect: "manual", headers: init.headers ?? {}, body: init.body });
  const text = await res.text();
  const type = res.headers.get("content-type") ?? "";
  let body = text;
  if (/json/.test(type)) body = JSON.parse(text, (k, v) => (k === "updatedAt" || k === "version" ? "<varies>" : v));
  else if (/markdown/.test(type)) body = "<help>";
  return { status: res.status, headers: Object.fromEntries(HEADERS.map((h) => [h, res.headers.get(h)])), body };
}

const auth = (token = TOKEN) => ({ authorization: `Bearer ${token}` });
const page = (headers = {}) => ({ origin: PAGE, ...headers });

test("post-deploy parity: with only the live bindings and no relay tables, existing callers get 0.4.2's answers", async () => {
  resetBeacons();
  const bindings = { MZOK_TOKEN: TOKEN, MZOK_RELAY_POLICIES: JSON.stringify(SECRET) };
  const old = await runtime(OLD, bindings);
  const neu = await runtime(NEW, bindings);
  try {
    await liveSchema(old.db);
    await liveSchema(neu.db);
    const cases = [
      ["GET", `${BASE}/v1/devices`, { headers: auth() }],
      ["GET", `${BASE}/v1/devices`, { headers: page(auth()) }],
      ["GET", `${BASE}/v1/devices/`, { headers: auth() }],
      ["GET", `${BASE}/v1/devices`, { headers: { authorization: `bearer   ${TOKEN}` } }],
      ["GET", `${BASE}/v1/devices`, {}],
      ["GET", `${BASE}/v1/devices`, { headers: page() }],
      ["GET", `${BASE}/v1/devices`, { headers: auth("wrong") }],
      ["GET", `${BASE}/v1/devices`, { headers: { authorization: `Basic ${TOKEN}` } }],
      ["POST", `${BASE}/v1/devices`, { headers: auth() }],
      ["OPTIONS", `${BASE}/v1/devices`, { headers: page({ "access-control-request-method": "GET", "access-control-request-headers": "authorization" }) }],
      ["OPTIONS", `${BASE}/v1/devices/x`, { headers: page({ "access-control-request-method": "PUT" }) }],
      ["OPTIONS", `${BASE}/v1/devices`, { headers: { origin: "https://evil.example" } }],
      ["GET", `${BASE}/v1/devices/oni-label`, { headers: auth() }],
      ["GET", `${BASE}/v1/devices/nobody`, { headers: auth() }],
      ["GET", `${BASE}/v1/devices/nobody`, { headers: page(auth()) }],
      ["PUT", `${BASE}/v1/devices/keeper-1`, { headers: auth(), body: JSON.stringify({ url: "https://keeper-1.trycloudflare.com/" }) }],
      ["PUT", `${BASE}/v1/devices/keeper-1`, { headers: page(auth()), body: JSON.stringify({ url: "https://keeper-1b.trycloudflare.com" }) }],
      ["PUT", `${BASE}/v1/devices/oni-label`, { headers: auth(), body: JSON.stringify({ url: originOf("oni-label"), kind: "service" }) }],
      ["PUT", `${BASE}/v1/devices/GB_DGX01_district`, { headers: auth(), body: JSON.stringify({ url: originOf("GB_DGX01_district") }) }],
      ["PUT", `${BASE}/v1/devices/keeper-1`, { headers: auth(), body: "not json" }],
      ["PUT", `${BASE}/v1/devices/keeper-1`, { headers: auth(), body: JSON.stringify({ url: "https://x.example", kind: "other" }) }],
      ["PUT", `${BASE}/v1/devices/keeper-1`, { headers: auth("wrong"), body: JSON.stringify({ url: "https://x.example" }) }],
      ["GET", `${BASE}/v1/devices`, { headers: auth() }],
      ["POST", `${BASE}/v1/devices/keeper-1`, { headers: auth() }],
      ["GET", `${BASE}/v1/devices/bad!id`, { headers: auth() }],
      ["GET", `${BASE}/v1/devices/%zz`, { headers: auth() }],
      ["GET", `${BASE}/v1/devices/a/b`, { headers: auth() }],
      ["DELETE", `${BASE}/v1/devices/keeper-1`, { headers: page(auth()) }],
      ["DELETE", `${BASE}/v1/devices/keeper-1`, { headers: auth() }],
      ["GET", `${BASE}/v1/nope`, { headers: auth() }],
      ["GET", `${BASE}/v1/nope`, {}],
      ["GET", "http://mzok.goback.workers.dev/v1/devices", { headers: auth() }],
      ["GET", `${BASE}/v1/devices`, { headers: { ...auth(), "cf-visitor": '{"scheme":"http"}' } }],
      ["GET", "http://mzok.goback.workers.dev/go/oni-label/cb?code=c", {}],
      ["GET", `${BASE}/go/GB_ai_3090_210/`, {}],
      ["GET", `${BASE}/go/GB_ai_3090_210`, {}],
      ["GET", `${BASE}/go/oni-label/app/auth/callback?code=c&state=a%20b`, {}],
      ["HEAD", `${BASE}/go/GB_DGX01_district/x`, {}],
      ["GET", `${BASE}/go/GB_DGX01_district/x`, { headers: page() }],
      ["POST", `${BASE}/go/oni-label/cb`, {}],
      ["GET", `${BASE}/go/nobody/`, {}],
      ["GET", `${BASE}/go/plain-dev/`, {}],
      ["GET", `${BASE}/go/http-dev/`, {}],
      ["GET", `${BASE}/go/path-dev/`, {}],
      ["GET", `${BASE}/go/bad!id/`, {}],
      ["GET", `${BASE}/go/`, {}],
      ["GET", `${BASE}/v1/health`, { headers: page() }],
      ["POST", `${BASE}/v1/health`, {}],
      ["GET", `${BASE}/api/help`, {}],
      ["GET", "http://mzok.goback.workers.dev/api/help", {}],
      ["GET", `${BASE}/v1/relay-policies/oni-label`, {}],
      ["GET", `${BASE}/v1/relay-policies`, { headers: auth() }],
    ];
    const diffs = [];
    for (const c of cases) {
      const a = await snap(old, c);
      const b = await snap(neu, c);
      try {
        assert.deepEqual(b, a);
      } catch {
        diffs.push({ request: `${c[0]} ${c[1].replace(BASE, "")}`, old: [a.status, a.body?.error], new: [b.status, b.body?.error] });
      }
    }
    assert.deepEqual(diffs, [{ request: "GET /v1/relay-policies", old: [404, "not_found"], new: [403, "forbidden_scope"] }],
      "only the new route answers differently, and only to a registry token");
    assert.deepEqual(await relayTables(neu.db), [], "nothing on this path creates the relay tables");
  } finally {
    await old.mf.dispose();
    await neu.mf.dispose();
  }
});

test("a different valid KEK makes every D1 row unusable: /go 503, usable:false, central retry 409; rollback needs the secret reconciled", async () => {
  resetBeacons();
  const persist = join(scratch, "kek-change");
  const KEK = randomBytes(32).toString("base64");
  const CENTRAL = `central-${randomBytes(8).toString("hex")}`;
  const OPERATOR = `operator-${randomBytes(8).toString("hex")}`;
  const bindings = { MZOK_TOKEN: TOKEN, MZOK_RELAY_POLICIES: JSON.stringify(SECRET), MZOK_POLICY_KEK: KEK,
    MZOK_CENTRAL_TOKEN: CENTRAL, MZOK_OPERATOR_TOKEN: OPERATOR };
  const go = async (rt, id) => (await rt.mf.dispatchFetch(`${BASE}/go/${id}/cb?code=c`, { redirect: "manual" })).status;
  const call = async (rt, method, path, token, body) => {
    const res = await rt.mf.dispatchFetch(BASE + path, { method, headers: auth(token), body: body && JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  const newKey = hex();
  const rotated = hex();
  const centralBody = { key: newKey, beaconPath: PATH, requestTag: "req-00000001" };
  let rt = await runtime(NEW, bindings, persist);
  try {
    await liveSchema(rt.db);
    assert.equal((await call(rt, "PUT", "/v1/devices/new-svc", TOKEN, { url: originOf("new-svc"), kind: "service" })).status, 200);
    beacons.set(originOf("new-svc"), { key: newKey, path: PATH });
    assert.equal((await call(rt, "PUT", "/v1/relay-policies/new-svc", CENTRAL, centralBody)).status, 200);
    assert.equal((await call(rt, "PUT", "/v1/relay-policies/GB_DGX01_district", OPERATOR, { key: rotated, beaconPath: PATH })).status, 200);
    assert.equal((await call(rt, "DELETE", "/v1/relay-policies/oni-label", OPERATOR)).status, 200);
    beacons.get(originOf("GB_DGX01_district")).key = rotated;
    assert.deepEqual([await go(rt, "new-svc"), await go(rt, "GB_DGX01_district"), await go(rt, "oni-label"), await go(rt, "GB_ai_3090_210")],
      [302, 302, 503, 302]);
  } finally {
    await rt.mf.dispose();
  }

  rt = await runtime(NEW, { ...bindings, MZOK_POLICY_KEK: randomBytes(32).toString("base64") }, persist);
  try {
    assert.deepEqual([await go(rt, "new-svc"), await go(rt, "GB_DGX01_district"), await go(rt, "oni-label"), await go(rt, "GB_ai_3090_210")],
      [503, 503, 503, 302], "no D1 row opens, none falls back to the secret; secret-only ids still relay");
    const listed = (await call(rt, "GET", "/v1/relay-policies", OPERATOR)).json.policies;
    assert.deepEqual(Object.fromEntries(listed.map((p) => [p.id, [p.source, p.usable]])), {
      "new-svc": ["d1", false], GB_DGX01_district: ["d1", false], "oni-label": ["d1", false], GB_ai_3090_210: ["secret", true],
    });
    const retry = await call(rt, "PUT", "/v1/relay-policies/new-svc", CENTRAL, centralBody);
    assert.deepEqual([retry.status, retry.json.error], [409, "policy_unusable"]);
    assert.equal((await call(rt, "PUT", "/v1/relay-policies/GB_DGX01_district", OPERATOR, { key: rotated, beaconPath: PATH })).status, 200);
    assert.equal(await go(rt, "GB_DGX01_district"), 302, "the operator rewrites a row under the new KEK");
  } finally {
    await rt.mf.dispose();
  }

  // Rolling back to 0.4.2 without reconciling the secret: the D1-only id stops, the tombstoned id relays again from the
  // secret, the rotated id fails its proof with the old key. This is why help.js asks for the secret to be fixed first.
  rt = await runtime(OLD, bindings, persist);
  try {
    assert.deepEqual([await go(rt, "new-svc"), await go(rt, "oni-label"), await go(rt, "GB_DGX01_district"), await go(rt, "GB_ai_3090_210")],
      [503, 302, 502, 302]);
  } finally {
    await rt.mf.dispose();
  }
});

test("/go survives a relay_policies table with other columns: secret ids still relay, the schema is left alone", async () => {
  resetBeacons();
  const rt = await runtime(NEW, { MZOK_TOKEN: TOKEN, MZOK_RELAY_POLICIES: JSON.stringify(SECRET) });
  try {
    await liveSchema(rt.db);
    await rt.db.prepare("CREATE TABLE relay_policies (id TEXT PRIMARY KEY, key TEXT NOT NULL, beacon TEXT)").run();
    await rt.db.prepare("INSERT INTO relay_policies (id, key, beacon) VALUES ('oni-label', 'stale', '/x')").run();
    const before = (await rt.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'relay_policies'").first()).sql;
    for (const [id, status] of [["GB_ai_3090_210", 302], ["oni-label", 302], ["GB_DGX01_district", 302], ["plain-dev", 503], ["nobody", 404]]) {
      const res = await rt.mf.dispatchFetch(`${BASE}/go/${id}/cb?code=c`, { redirect: "manual" });
      await res.arrayBuffer();
      assert.equal(res.status, status, id);
      if (status === 302) assert.equal(res.headers.get("location"), `${originOf(id)}/cb?code=c`);
    }
    assert.equal((await rt.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'relay_policies'").first()).sql, before);
    assert.deepEqual(await relayTables(rt.db), ["relay_policies"]);
  } finally {
    await rt.mf.dispose();
  }
});
