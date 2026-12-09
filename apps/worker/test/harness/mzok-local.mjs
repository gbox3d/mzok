// Local MZOK for the service registration harness (plan v2, board #1949, step P0).
//
// startLocalMzok(config) runs src/*.js in Miniflare with an in-memory D1 built from migrations/*.sql, the way
// api.test.mjs does. The Worker's beacon fetches go through outboundService to loopback stub beacons, and a small
// node:http front on 127.0.0.1 logs every call (method, path, query keys, status, token class) and can arm faults.
// Nothing leaves 127.0.0.1: cf is off and every Worker fetch goes through outboundService. Token values, keys,
// query values and bodies are never logged or printed: only token classes are.
//
// CLI: node mzok-local.mjs <config.json> [--watch-stdin]
//   prints one JSON line {"ready":true,url,mfUrl,port,version,schema,tokenClasses,...} and serves until SIGTERM
//   (or until stdin closes, with --watch-stdin, so a dead parent never leaves it running).
//
// config (every field optional):
//   tokens     {registry, central, operator, kek}: MZOK_TOKEN, MZOK_CENTRAL_TOKEN, MZOK_OPERATOR_TOKEN,
//              MZOK_POLICY_KEK. Missing ones are generated. The kek is base64 of 32 bytes, the Worker's own format;
//              any other kek makes the runner refuse to start.
//   policies   {id: {key, beaconPath}} -> MZOK_RELAY_POLICIES. null or absent: no such binding.
//   routes     {"https://origin": "http://127.0.0.1:<port>"}: where beacon fetches for that origin go.
//   devices    [{id, url, kind?}]
//   schema     "current" (every migration) | "runtime-kind" (0001 and 0002 only: the kind column comes from the
//              Worker's runtime ALTER, as on the live D1)
//   seed       "worker" (PUT /v1/devices/{id} with the registry token; default for "current") |
//              "direct" (INSERT, so the schema stays as migrated; default for "runtime-kind")
//   persistDir directory for D1 across restarts; migrations already recorded in d1_migrations are not re-applied.
import http from "node:http";
import { randomBytes } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const ROOT = new URL("../../", import.meta.url);
const MIGRATIONS = new URL("migrations/", ROOT);
const RUNTIME_KIND = ["0001_init.sql", "0002_simplify.sql"];
const LOOPBACK = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/;
const ORIGIN = /^https:\/\/[a-z0-9.-]+$/;
const BINDINGS = { registry: "MZOK_TOKEN", central: "MZOK_CENTRAL_TOKEN", operator: "MZOK_OPERATOR_TOKEN", kek: "MZOK_POLICY_KEK" };
const FAULT_MODES = new Set(["status", "drop", "delay"]);
const KEK = /^[A-Za-z0-9+/]{43}=$/;

const secret = () => randomBytes(32).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function startLocalMzok(config = {}) {
  const schema = config.schema ?? "current";
  if (!["current", "runtime-kind"].includes(schema)) throw new Error(`unknown schema mode ${schema}`);
  const seed = config.seed ?? (schema === "current" ? "worker" : "direct");
  const tokens = {};
  for (const name of Object.keys(BINDINGS)) tokens[name] = config.tokens?.[name] || (name === "kek" ? randomBytes(32).toString("base64") : secret());
  if (new Set(Object.values(tokens)).size !== Object.keys(tokens).length) throw new Error("token classes must have distinct values");
  if (!KEK.test(tokens.kek)) throw new Error("tokens.kek must be base64 of 32 bytes (44 characters with padding)");
  const routes = { ...(config.routes ?? {}) };
  for (const [origin, target] of Object.entries(routes)) checkRoute(origin, target);

  const state = { seq: 0, requests: [], outbound: [], faults: [] };
  const names = (await readdir(new URL("src/", ROOT))).filter((n) => n.endsWith(".js"));
  names.sort((a, b) => (a === "index.js" ? -1 : b === "index.js" ? 1 : a.localeCompare(b)));
  const bindings = Object.fromEntries(Object.entries(BINDINGS).map(([name, binding]) => [binding, tokens[name]]));
  if (config.policies) bindings.MZOK_RELAY_POLICIES = JSON.stringify(config.policies);

  const mf = new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1",
    port: 0,
    cf: false,
    telemetry: { enabled: false },
    ...(config.persistDir ? { resourcePersistencePath: config.persistDir } : {}),
    modulesRoot: fileURLToPath(ROOT),
    modules: names.map((n) => ({ type: "ESModule", path: fileURLToPath(new URL(`src/${n}`, ROOT)) })),
    compatibilityDate: "2026-09-01",
    d1Databases: ["DB"],
    bindings,
    outboundService: (request) => outbound(request, routes, state),
  }));
  let server;
  try {
    const mfUrl = new URL(await mf.ready);
    const db = await mf.getD1Database("DB");
    await migrate(db, schema);
    for (const device of config.devices ?? []) await seedDevice(mf, db, tokens.registry, device, seed);
    const health = await mf.dispatchFetch("http://127.0.0.1/v1/health");
    const { version } = await health.json();
    server = http.createServer((req, res) => {
      front(req, res, { mfUrl, tokens, state, db, routes }).catch(() => {
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "harness_front" }));
      });
    });
    await new Promise((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
    const port = server.address().port;
    return {
      url: `http://127.0.0.1:${port}`,
      mfUrl: mfUrl.origin,
      port,
      version,
      schema,
      tokens,
      fault: (spec) => armFault(state, spec),
      clearFaults: () => { state.faults.length = 0; },
      log: (since = 0) => readLog(state, since),
      route: (origin, target) => { checkRoute(origin, target); routes[origin] = target; },
      schemaInfo: () => schemaInfo(db),
      db,
      async dispose() {
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
        await mf.dispose();
      },
    };
  } catch (error) {
    server?.close();
    await mf.dispose();
    throw error;
  }
}

function checkRoute(origin, target) {
  if (!ORIGIN.test(origin) || new URL(origin).origin !== origin) throw new Error("a route key must be a canonical https origin");
  if (!LOOPBACK.test(target)) throw new Error("a route target must be http://127.0.0.1:<port>");
}

// wrangler's own bookkeeping table, so a persisted D1 is not migrated twice and a test can read what was recorded.
async function migrate(db, schema) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE,
    applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)`).run();
  const applied = new Set((await db.prepare("SELECT name FROM d1_migrations").all()).results.map((r) => r.name));
  const all = (await readdir(MIGRATIONS)).filter((n) => n.endsWith(".sql")).sort();
  for (const name of schema === "runtime-kind" ? RUNTIME_KIND : all) {
    if (applied.has(name)) continue;
    // miniflare's db.exec works line by line, so drop comments and split on ; (as api.test.mjs does).
    const sql = await readFile(new URL(name, MIGRATIONS), "utf8");
    for (const statement of sql.replace(/--.*$/gm, "").split(";")) {
      if (statement.trim()) await db.prepare(statement).run();
    }
    await db.prepare("INSERT INTO d1_migrations(name) VALUES(?)").bind(name).run();
  }
}

async function seedDevice(mf, db, registryToken, device, seed) {
  if (seed === "direct") {
    await db.prepare(`INSERT INTO devices (id, url, updated_at) VALUES (?1, ?2, ?3)
      ON CONFLICT(id) DO UPDATE SET url = excluded.url, updated_at = excluded.updated_at`).bind(device.id, device.url, Date.now()).run();
    return;
  }
  const body = { url: device.url, ...(device.kind ? { kind: device.kind } : {}) };
  const res = await mf.dispatchFetch(`http://127.0.0.1/v1/devices/${device.id}`, {
    method: "PUT", headers: { authorization: `Bearer ${registryToken}` }, body: JSON.stringify(body),
  });
  if (res.status !== 200) throw new Error(`seeding device ${device.id} answered ${res.status}`);
  await res.arrayBuffer();
}

function tokenClass(header, tokens) {
  if (!header) return "none";
  const m = /^Bearer\s+(\S+)$/i.exec(header);
  if (!m) return "other";
  for (const [name, value] of Object.entries(tokens)) if (m[1] === value) return name;
  return "other";
}

async function outbound(request, routes, state) {
  const url = new URL(request.url);
  const entry = {
    seq: ++state.seq, method: request.method, origin: url.origin, path: url.pathname,
    queryKeys: [...url.searchParams.keys()], authorization: request.headers.has("authorization"),
    routed: Object.hasOwn(routes, url.origin), status: 404,
  };
  state.outbound.push(entry);
  if (!entry.routed) return new Response("no route", { status: 404 });
  try {
    const body = ["GET", "HEAD"].includes(request.method) ? undefined : await request.arrayBuffer();
    const res = await fetch(routes[url.origin] + url.pathname + url.search, {
      method: request.method, body, redirect: "manual",
      headers: { accept: request.headers.get("accept") ?? "*/*" },
    });
    entry.status = res.status;
    const headers = {};
    for (const name of ["content-type", "location"]) if (res.headers.has(name)) headers[name] = res.headers.get(name);
    return new Response(await res.arrayBuffer(), { status: res.status, headers });
  } catch {
    entry.status = 0;
    return new Response("beacon unreachable", { status: 502 });
  }
}

function armFault(state, spec) {
  const fault = {
    match: spec?.match, mode: spec?.mode, status: spec?.status ?? 500, ms: spec?.ms ?? 0, times: spec?.times ?? 1,
  };
  if (typeof fault.match !== "string" || !/^[A-Z]+ \//.test(fault.match)) throw new Error('match is "METHOD /path-prefix"');
  if (!FAULT_MODES.has(fault.mode)) throw new Error("mode is status, drop or delay");
  if (!Number.isInteger(fault.status) || fault.status < 100 || fault.status > 599) throw new Error("status is 100..599");
  if (!Number.isInteger(fault.ms) || fault.ms < 0 || fault.ms > 60000) throw new Error("ms is 0..60000");
  if (!Number.isInteger(fault.times) || fault.times < 1) throw new Error("times is 1 or more");
  state.faults.push(fault);
  return state.faults.length;
}

function takeFault(state, method, path) {
  const index = state.faults.findIndex((f) => `${method} ${path}`.startsWith(f.match));
  if (index < 0) return null;
  const fault = state.faults[index];
  if (--fault.times === 0) state.faults.splice(index, 1);
  return fault;
}

function readLog(state, since) {
  return {
    seq: state.seq,
    requests: state.requests.filter((e) => e.seq > since),
    outbound: state.outbound.filter((e) => e.seq > since),
  };
}

async function schemaInfo(db) {
  const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()).results.map((r) => r.name);
  const devices = (await db.prepare("PRAGMA table_info(devices)").all()).results.map((c) => c.name);
  const migrations = tables.includes("d1_migrations")
    ? (await db.prepare("SELECT name FROM d1_migrations ORDER BY id").all()).results.map((r) => r.name) : [];
  return { tables, devices, migrations };
}

async function readBody(req, limit = 65536) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function reply(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function control(req, res, url, ctx) {
  const { state, db, routes } = ctx;
  const route = `${req.method} ${url.pathname}`;
  try {
    if (route === "POST /__harness/fault") return reply(res, 200, { ok: true, armed: armFault(state, JSON.parse(await readBody(req))) });
    if (route === "DELETE /__harness/fault") { state.faults.length = 0; return reply(res, 200, { ok: true }); }
    if (route === "GET /__harness/log") return reply(res, 200, readLog(state, Number(url.searchParams.get("since") ?? 0)));
    if (route === "GET /__harness/schema") return reply(res, 200, await schemaInfo(db));
    if (route === "POST /__harness/routes") {
      const added = JSON.parse(await readBody(req));
      for (const [origin, target] of Object.entries(added)) checkRoute(origin, target);
      Object.assign(routes, added);
      return reply(res, 200, { ok: true, routes: Object.keys(routes).length });
    }
  } catch (error) {
    return reply(res, 400, { ok: false, error: "harness_control", message: String(error?.message ?? error) });
  }
  return reply(res, 404, { ok: false, error: "harness_control", message: `${route} is not a harness route` });
}

async function front(req, res, ctx) {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname.startsWith("/__harness/")) return control(req, res, url, ctx);
  const { mfUrl, tokens, state } = ctx;
  const entry = {
    seq: ++state.seq, method: req.method, path: url.pathname, queryKeys: [...url.searchParams.keys()],
    token: tokenClass(req.headers.authorization, tokens), status: null, fault: null,
  };
  state.requests.push(entry);
  const fault = takeFault(state, req.method, url.pathname);
  const body = await readBody(req, 1 << 20);
  if (fault?.mode === "status") {
    entry.status = fault.status;
    entry.fault = "status";
    return reply(res, fault.status, { ok: false, error: "harness_fault", message: "fault armed by the harness" });
  }
  if (fault?.mode === "delay") {
    entry.fault = "delay";
    await sleep(fault.ms);
  }
  // Miniflare honours MF-* headers from any client (MF-Original-URL rewrites request.url): the real edge does not.
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !name.startsWith("mf-")));
  const upstream = await new Promise((ok, fail) => {
    const out = http.request({ host: mfUrl.hostname, port: mfUrl.port, method: req.method, path: req.url, headers }, ok);
    out.once("error", fail);
    out.end(body);
  });
  entry.status = upstream.statusCode;
  if (fault?.mode === "drop") {
    // The write happened upstream; the caller never hears about it.
    entry.fault = "drop";
    upstream.resume();
    await new Promise((r) => upstream.once("end", r));
    req.socket.destroy();
    return;
  }
  res.writeHead(upstream.statusCode, upstream.headers);
  upstream.pipe(res);
}

async function main(argv) {
  const [configPath, ...flags] = argv;
  if (!configPath) {
    process.stderr.write("usage: node mzok-local.mjs <config.json> [--watch-stdin]\n");
    process.exit(2);
  }
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const mzok = await startLocalMzok(config);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await mzok.dispose().catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  if (flags.includes("--watch-stdin")) {
    process.stdin.on("end", stop).on("close", stop).resume();
  }
  process.stdout.write(JSON.stringify({
    ready: true, url: mzok.url, mfUrl: mzok.mfUrl, port: mzok.port, version: mzok.version, schema: mzok.schema,
    tokenClasses: Object.keys(BINDINGS), relayPolicies: Object.keys(config.policies ?? {}),
    routes: Object.keys(config.routes ?? {}), devices: (config.devices ?? []).map((d) => d.id),
    persisted: Boolean(config.persistDir),
  }) + "\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(JSON.stringify({ ready: false, error: String(error?.message ?? error) }) + "\n");
    process.exit(1);
  });
}
