// Worker 를 로컬 workerd(miniflare) + 로컬 D1 에 올려 HTTP 계약을 잰다. 네트워크도 계정도 필요 없다.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createHmac } from "node:crypto";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import worker from "../src/index.js";

const TOKEN = "token-for-tests";
const BASE = "http://localhost";
const PROOF_KEY = "miniflare-device-proof-key-for-tests-only";
let mf;
let runtimeOptions;

before(async () => {
  // scriptPath 하나만 주면 miniflare 는 import 한 다른 파일(help.js)을 싣지 않는다("No such module").
  // 배포는 wrangler 가 번들링하므로 상관없고, 여기서는 src/ 의 파일을 전부 모듈로 넘긴다 — index.js 가 먼저.
  const root = new URL("../", import.meta.url);
  const names = (await readdir(new URL("src/", root))).filter((n) => n.endsWith(".js"));
  names.sort((a, b) => (a === "index.js" ? -1 : b === "index.js" ? 1 : a.localeCompare(b)));
  runtimeOptions = {
    modulesRoot: fileURLToPath(root),
    modules: names.map((n) => ({ type: "ESModule", path: fileURLToPath(new URL(`src/${n}`, root)) })),
    compatibilityDate: "2026-09-01",
    d1Databases: ["DB"],
    bindings: {
      MZOK_TOKEN: TOKEN,
      MZOK_RELAY_POLICIES: JSON.stringify({ "go-proof": { key: PROOF_KEY, beaconPath: "/auth/relay-proof" } }),
    },
    outboundService: (request) => {
      const url = new URL(request.url);
      assert.equal(url.origin, "https://proved.example");
      assert.equal(url.pathname, "/auth/relay-proof");
      assert.deepEqual([...url.searchParams.keys()], ["n"]);
      assert.equal(request.headers.has("authorization"), false);
      const mac = createHmac("sha256", PROOF_KEY).update(`${url.searchParams.get("n")}|${url.origin}`).digest("hex");
      return new Response(JSON.stringify({ mac }), { headers: { "content-type": "application/json" } });
    },
  };
  mf = new Miniflare(convertV4MiniflareOptions(runtimeOptions));
  // 운영과 같은 마이그레이션 파일을 같은 순서로 적용한다 — 스키마를 테스트용으로 따로 두지 않는다.
  // (miniflare 의 db.exec 는 줄 단위라 주석을 지우고 ; 로 나눠 돌린다.)
  const db = await mf.getD1Database("DB");
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of (await readdir(dir)).filter((n) => n.endsWith(".sql")).sort()) {
    if (f === "0003_device_kind.sql") {
      await db.prepare("INSERT INTO devices (id, url, updated_at) VALUES (?, ?, ?)")
        .bind("legacy-migration", "https://legacy.example", 1700000000000).run();
    }
    const sql = await readFile(new URL(f, dir), "utf8");
    for (const stmt of sql.replace(/--.*$/gm, "").split(";")) {
      if (stmt.trim()) await db.prepare(stmt).run();
    }
  }
});

after(() => mf?.dispose());

async function call(method, path, { token = TOKEN, body, base = BASE } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await mf.dispatchFetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

const put = (id, url, kind) => call("PUT", `/v1/devices/${id}`, { body: { url, ...(kind === undefined ? {} : { kind }) } });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function legacyRuntime() {
  const instance = new Miniflare(convertV4MiniflareOptions(runtimeOptions));
  const db = await instance.getD1Database("DB");
  for (const name of ["0001_init.sql", "0002_simplify.sql"]) {
    const sql = await readFile(new URL(`../migrations/${name}`, import.meta.url), "utf8");
    for (const statement of sql.replace(/--.*$/gm, "").split(";")) {
      if (statement.trim()) await db.prepare(statement).run();
    }
  }
  for (let i = 0; i < 11; i++) {
    await db.prepare("INSERT INTO devices (id, url, updated_at) VALUES (?, ?, ?)")
      .bind(`legacy-${i}`, `https://legacy-${i}.example`, 1700000000000 + i).run();
  }
  return { instance, db };
}

test("health 는 토큰 없이 답한다", async () => {
  const r = await call("GET", "/v1/health", { token: null });
  assert.equal(r.status, 200);
  assert.equal(r.json.name, "mzok");
});

test("/api/help 는 토큰 없이 markdown 으로, 이 서버의 주소·버전과 모든 경로·에러 코드를 담는다", async () => {
  const res = await mf.dispatchFetch("https://mzok.example.workers.dev/api/help");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^text\/markdown/);
  const md = await res.text();
  assert.ok(md.includes("`https://mzok.example.workers.dev`"), "주소는 요청마다 계산한다");
  const version = (await call("GET", "/v1/health", { token: null })).json.version;
  assert.ok(md.includes(`\`${version}\``));
  for (const route of ["PUT /v1/devices/{id}", "GET /v1/devices", "GET /v1/devices/{id}", "DELETE /v1/devices/{id}", "GET /go/{id}", "GET /v1/health", "GET /api/help"]) {
    assert.ok(md.includes(route), `도움말에 ${route}`);
  }
  for (const code of ["bad_id", "bad_url", "bad_kind", "unauthorized", "https_required", "no_device", "not_found", "method_not_allowed", "internal"]) {
    assert.ok(md.includes(`\`${code}\``), `도움말에 에러 코드 ${code}`);
  }
  const overHttp = await mf.dispatchFetch("http://mzok.example.workers.dev/api/help");
  assert.equal(overHttp.status, 200, "토큰이 안 실리니 http 도 답한다");
  const httpMd = await overHttp.text();
  assert.ok(httpMd.includes("B=https://mzok.example.workers.dev"), "http 로 읽어도 예시 주소는 https — 복사한 토큰이 평문으로 가지 않게");
  assert.equal(httpMd.includes("http://mzok.example.workers.dev"), false);
  assert.equal((await mf.dispatchFetch("https://mzok.example.workers.dev/api/help", { method: "POST" })).status, 405);
});

test("CORS 는 관리 페이지 출처(GitHub Pages) 하나에만 — preflight 는 2시간 기억, 에러 답에도 붙는다", async () => {
  const PAGE = "https://gbox3d.github.io";
  const pre = await mf.dispatchFetch(`${BASE}/v1/devices`, {
    method: "OPTIONS",
    headers: { origin: PAGE, "access-control-request-method": "GET", "access-control-request-headers": "authorization" },
  });
  assert.equal(pre.status, 204, "preflight 는 토큰 없이 통과");
  assert.equal(pre.headers.get("access-control-allow-origin"), PAGE);
  assert.match(pre.headers.get("access-control-allow-headers"), /authorization/);
  assert.equal(pre.headers.get("access-control-max-age"), "7200");

  const list = await mf.dispatchFetch(`${BASE}/v1/devices`, { headers: { origin: PAGE, authorization: `Bearer ${TOKEN}` } });
  assert.equal(list.status, 200);
  assert.equal(list.headers.get("access-control-allow-origin"), PAGE);
  const denied = await mf.dispatchFetch(`${BASE}/v1/devices`, { headers: { origin: PAGE } });
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get("access-control-allow-origin"), PAGE, "페이지가 401 을 읽어 '토큰이 틀렸다'고 말할 수 있게");

  const other = await mf.dispatchFetch(`${BASE}/v1/devices`, {
    method: "OPTIONS",
    headers: { origin: "https://evil.example", "access-control-request-method": "GET" },
  });
  assert.equal(other.headers.get("access-control-allow-origin"), null, "다른 출처의 브라우저 페이지는 막힌다");
  assert.equal((await call("GET", "/v1/devices")).json.ok, true, "Origin 없는 호출(스크립트·기기)은 그대로");
});

test("토큰이 없거나 틀리면 401", async () => {
  assert.equal((await call("GET", "/v1/devices", { token: null })).status, 401);
  assert.equal((await call("GET", "/v1/devices", { token: "wrong" })).status, 401);
  assert.equal((await call("PUT", "/v1/devices/pi", { token: "wrong", body: { url: "https://a.example" } })).status, 401);
});

test("같은 ID 로 넣으면 덮어쓰고, 없으면 새로 만든다", async () => {
  const made = await put("pi-01", "https://alpha.trycloudflare.com/");
  assert.equal(made.status, 200);
  assert.equal(made.json.device.url, "https://alpha.trycloudflare.com", "뒤따르는 / 는 뗀다");
  assert.equal(made.json.device.kind, "device", "분류를 생략한 새 행은 기기");

  await pause(20);
  const over = await put("pi-01", "https://beta.trycloudflare.com");
  assert.equal(over.json.device.url, "https://beta.trycloudflare.com");
  assert.ok(over.json.device.updatedAt > made.json.device.updatedAt, "updatedAt = 마지막 PUT 시각");

  const one = await call("GET", "/v1/devices/pi-01");
  assert.equal(one.json.device.url, "https://beta.trycloudflare.com");
  assert.equal(one.json.device.kind, "device", "분류를 생략한 갱신은 기기 분류를 보존");
  assert.deepEqual(Object.keys(one.json.device).sort(), ["id", "kind", "updatedAt", "url"]);
});

test("분류 마이그레이션은 기존 기기의 주소와 갱신 시각을 보존한다", async () => {
  const one = await call("GET", "/v1/devices/legacy-migration");
  assert.deepEqual(one.json.device, {
    id: "legacy-migration", url: "https://legacy.example", updatedAt: "2023-11-14T22:13:20.000Z", kind: "device",
  });
  assert.ok((await call("GET", "/v1/devices")).json.devices.some((d) => d.id === "legacy-migration"));
});

test("목록은 기기만 ID 순으로, 서비스는 개별 조회 가능", async () => {
  await put("zz-last", "https://z.trycloudflare.com");
  await put("aa-first", "https://a.trycloudflare.com", "device");
  const service = await put("list-service", "https://service.example", "service");
  assert.equal(service.status, 200);
  assert.equal(service.json.device.kind, "service");
  const devices = (await call("GET", "/v1/devices")).json.devices;
  const ids = devices.map((d) => d.id);
  assert.deepEqual(ids, [...ids].sort());
  assert.ok(ids.includes("aa-first") && ids.includes("zz-last"));
  assert.equal(ids.includes("list-service"), false);
  assert.ok(devices.every((d) => d.kind === "device"));
  assert.deepEqual((await call("GET", "/v1/devices/list-service")).json.device, service.json.device);
});

test("기존 행은 명시적으로 재분류할 수 있고, url 만 보내는 게시기는 서비스 분류를 보존한다", async () => {
  const id = "reclassified-entry";
  await put(id, "https://before.example");
  assert.ok((await call("GET", "/v1/devices")).json.devices.some((d) => d.id === id));
  const service = await put(id, "https://before.example", "service");
  assert.equal(service.json.device.kind, "service");
  await pause(20);
  const heartbeat = await put(id, "https://after.example");
  assert.equal(heartbeat.status, 200);
  assert.equal(heartbeat.json.device.kind, "service");
  assert.equal(heartbeat.json.device.url, "https://after.example");
  assert.ok(heartbeat.json.device.updatedAt > service.json.device.updatedAt);
  assert.deepEqual((await call("GET", `/v1/devices/${id}`)).json.device, heartbeat.json.device);
  assert.equal((await call("GET", "/v1/devices")).json.devices.some((d) => d.id === id), false,
    "기존 url-only heartbeat 로 서비스가 기기 목록에 다시 나타나지 않는다");
  const device = await put(id, "https://after.example", "device");
  assert.equal(device.json.device.kind, "device");
  assert.ok((await call("GET", "/v1/devices")).json.devices.some((d) => d.id === id));
});

test("잘못된 분류는 400 이며 새 행이나 기존 주소를 변경하지 않는다", async () => {
  const existing = await put("valid-kind", "https://unchanged.example", "service");
  for (const kind of [null, true, 0, "", "DEVICE", "service ", "unknown", [], {}]) {
    for (const id of ["valid-kind", "invalid-kind-new"]) {
      const rejected = await put(id, "https://must-not-change.example", kind);
      assert.equal(rejected.status, 400, JSON.stringify(kind));
      assert.equal(rejected.json.error, "bad_kind");
    }
  }
  assert.deepEqual((await call("GET", "/v1/devices/valid-kind")).json.device, existing.json.device);
  assert.equal((await call("GET", "/v1/devices/invalid-kind-new")).status, 404);
});

test("삭제는 멱등이고, 지운 기기는 404", async () => {
  await put("pi-del", "https://d.trycloudflare.com");
  const del = await call("DELETE", "/v1/devices/pi-del");
  assert.equal(del.json.deleted, true);
  assert.equal((await call("GET", "/v1/devices/pi-del")).status, 404);
  assert.equal((await call("DELETE", "/v1/devices/pi-del")).json.deleted, false);
});

test("주소는 검사한 정규형으로 저장하고, 이상한 값은 400", async () => {
  assert.equal((await put("pi-n", "https:nosl.example")).json.device.url, "https://nosl.example");
  assert.equal((await put("pi-n", "HTTPS://Up.Example:443/Base/")).json.device.url, "https://up.example/Base");
  assert.equal((await put("pi-n", 'https://a.example/x"y')).json.device.url, "https://a.example/x%22y");

  for (const bad of [
    "ftp://x.example",
    "not a url",
    "https://user:pw@x.example",
    "https://good.example/\nhttps://evil.example/",
    "\u0001https://a.example",
    "https://a.example/?q=1",
    "https://a.example/#frag",
    undefined,
  ]) {
    assert.equal((await put("pi-n", bad)).json.error, "bad_url", JSON.stringify(bad));
  }
  assert.equal((await call("PUT", "/v1/devices/pi-n", { body: "{not json" })).json.error, "bad_url");
  assert.equal((await call("PUT", "/v1/devices/pi-n", { body: "[1,2]" })).json.error, "bad_url");
});

test("잘못된 ID 와 %이스케이프는 500 이 아니라 400", async () => {
  assert.equal((await call("GET", "/v1/devices/bad!id")).status, 400);
  assert.equal((await call("GET", "/v1/devices/%E0%A4")).status, 400);
  assert.equal((await call("GET", "/v1/devices/%")).status, 400);
  assert.equal((await put("a..b", "https://ok.example")).status, 200, "점이 섞인 보통 ID 는 된다");
});

test("로컬이 아닌 http:// 는 토큰을 보기 전에 거절한다", async () => {
  const r = await call("GET", "/v1/devices", { base: "http://mzok.example.workers.dev" });
  assert.equal(r.status, 403);
  assert.equal(r.json.error, "https_required");
  assert.equal((await call("GET", "/v1/devices", { base: "https://mzok.example.workers.dev" })).status, 200);
  assert.equal((await call("GET", "/v1/health", { base: "http://mzok.example.workers.dev" })).status, 200);
});

test("공개 중계는 HTTPS·기기별 신뢰 설정이 필요하다 — 없는 기기 404, 잘못된 id 400, POST 405", async () => {
  await put("go-01", "https://abc.trycloudflare.com/");
  const go = (u, init = {}) => mf.dispatchFetch(u, { redirect: "manual", ...init });
  const cb = await go("https://mzok.example.workers.dev/go/go-01/omtide/auth/callback?code=abc&state=x%20y");
  assert.equal(cb.status, 503);
  assert.equal((await cb.json()).error, "relay_unconfigured");
  assert.equal(cb.headers.get("location"), null);
  assert.equal(cb.headers.get("cache-control"), "no-store");
  assert.equal(cb.headers.get("referrer-policy"), "no-referrer");
  const http = await go("http://mzok.example.workers.dev/go/go-01/x");
  assert.equal(http.status, 403, "콜백의 code/state 도 HTTPS 로만 받는다");
  const none = await go("https://mzok.example.workers.dev/go/no-such/x");
  assert.equal(none.status, 404);
  assert.equal((await none.json()).error, "no_device");
  const bad = await go("https://mzok.example.workers.dev/go/bad%20id/x");
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, "bad_id");
  const post = await go("https://mzok.example.workers.dev/go/go-01", { method: "POST" });
  assert.equal(post.status, 405);
  await call("DELETE", "/v1/devices/go-01");
});

test("없는 경로 404, 안 받는 메서드 405", async () => {
  assert.equal((await call("GET", "/v1/nope")).status, 404);
  assert.equal((await call("GET", "/v1/tokens")).status, 404, "토큰 API 는 없어졌다");
  assert.equal((await call("POST", "/v1/devices/pi-x", { body: {} })).status, 405);
  assert.equal((await call("POST", "/v1/devices", { body: {} })).status, 405);
  assert.equal((await call("POST", "/v1/health")).status, 405);
});

test("실제 workerd·D1 은 기기와 숨긴 서비스 모두 소유 증명 뒤에만 원래 콜백으로 이동한다", async () => {
  for (const kind of ["device", "service"]) {
    await put("go-proof", "https://proved.example", kind);
    assert.equal((await call("GET", "/v1/devices")).json.devices.some((d) => d.id === "go-proof"), kind === "device");
    const res = await mf.dispatchFetch("https://mzok.example.workers.dev/go/go-proof/app/auth/callback?code=synthetic&state=x%20y", { redirect: "manual" });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "https://proved.example/app/auth/callback?code=synthetic&state=x%20y");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  }
  await put("go-proof", "http://proved.example");
  const denied = await mf.dispatchFetch("https://mzok.example.workers.dev/go/go-proof/app/auth/callback?code=synthetic", { redirect: "manual" });
  assert.equal(denied.status, 502);
  assert.equal(denied.headers.get("location"), null);
  await call("DELETE", "/v1/devices/go-proof");
});

test("0002 운영 스키마는 인증된 첫 목록 조회에서만 초기화되며 11개 기존 행과 동시 요청을 보존한다", async () => {
  const { instance, db } = await legacyRuntime();
  try {
    const before = (await db.prepare("SELECT * FROM devices ORDER BY id").all()).results;
    for (const [path, headers, status] of [
      ["/v1/devices", {}, 401],
      ["/v1/health", {}, 200],
      ["/api/help", {}, 200],
      ["/go/missing", {}, 404],
      ["/v1/unknown", { authorization: `Bearer ${TOKEN}` }, 404],
    ]) {
      assert.equal((await instance.dispatchFetch(BASE + path, { headers })).status, status);
      assert.equal((await db.prepare("PRAGMA table_info(devices)").all()).results.some((c) => c.name === "kind"), false);
    }
    const request = () => instance.dispatchFetch(BASE + "/v1/devices", { headers: { authorization: `Bearer ${TOKEN}` } });
    const responses = await Promise.all(Array.from({ length: 8 }, request));
    for (const response of [...responses, await request()]) {
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.devices.length, 11);
      assert.ok(body.devices.every((d) => d.kind === "device"));
    }
    const after = (await db.prepare("SELECT * FROM devices ORDER BY id").all()).results;
    assert.deepEqual(after.map(({ kind, ...row }) => row), before);
    assert.ok(after.every((row) => row.kind === "device"));
  } finally {
    await instance.dispose();
  }
});

test("0002 운영 스키마의 첫 PUT 은 서비스를 등록하면서 기존 기기 11개를 그대로 둔다", async () => {
  const { instance, db } = await legacyRuntime();
  try {
    const before = (await db.prepare("SELECT * FROM devices ORDER BY id").all()).results;
    const response = await instance.dispatchFetch(BASE + "/v1/devices/new-service", {
      method: "PUT", headers: { authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ url: "https://service.example", kind: "service" }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).device.kind, "service");
    const after = (await db.prepare("SELECT id, url, updated_at FROM devices WHERE kind = 'device' ORDER BY id").all()).results;
    assert.deepEqual(after, before);
  } finally {
    await instance.dispose();
  }
});

test("스키마 초기화는 같은 DB 에서 한 번만 실행하고 동시 요청이 그 결과를 공유한다", async () => {
  let checks = 0, additions = 0;
  const db = {
    prepare(sql) {
      if (sql.startsWith("PRAGMA")) return { all: async () => { checks++; await pause(10); return { results: [] }; } };
      if (sql.startsWith("ALTER")) return { run: async () => { additions++; await pause(10); } };
      return { all: async () => ({ results: [] }) };
    },
  };
  const request = () => worker.fetch(new Request(BASE + "/v1/devices", { headers: { authorization: `Bearer ${TOKEN}` } }), { DB: db, MZOK_TOKEN: TOKEN });
  for (const response of [...await Promise.all(Array.from({ length: 8 }, request)), await request()]) assert.equal(response.status, 200);
  assert.equal(checks, 1);
  assert.equal(additions, 1);
});

test("동시 isolate 의 중복 열 오류만 실제 열을 다시 확인한 뒤 허용하고, 실패는 다음 요청에서 재시도한다", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const [message, columnExists, expected] of [
    ["D1_ERROR: duplicate column name: kind: SQLITE_ERROR", true, 200],
    ["D1_ERROR: duplicate column name: kind: SQLITE_ERROR", false, 500],
    ["storage unavailable", true, 500],
  ]) {
    let checks = 0, additions = 0;
    const db = {
      prepare(sql) {
        if (sql.startsWith("PRAGMA")) return { all: async () => ({ results: ++checks > 1 && columnExists ? [{ name: "kind" }] : [] }) };
        if (sql.startsWith("ALTER")) return { run: async () => { additions++; throw new Error(message); } };
        return { all: async () => ({ results: [] }) };
      },
    };
    const request = () => worker.fetch(new Request(BASE + "/v1/devices", { headers: { authorization: `Bearer ${TOKEN}` } }), { DB: db, MZOK_TOKEN: TOKEN });
    assert.equal((await request()).status, expected);
    assert.equal(additions, 1);
    assert.equal(checks, message.startsWith("D1_ERROR") ? 2 : 1, "일반 실패는 열을 재확인해서 성공으로 바꾸지 않는다");
    if (expected === 500) {
      const priorChecks = checks;
      assert.equal((await request()).status, columnExists ? 200 : 500);
      assert.ok(checks > priorChecks, "실패한 promise 를 캐시하지 않는다");
    }
  }
});
