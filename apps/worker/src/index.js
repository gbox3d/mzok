// MZOK — 기기 ID → 주소. 같은 ID 로 넣으면 덮어쓰고, 없으면 새로 만든다. 목록을 본다.
//
// 토큰은 셋이다(Worker secret). 범위가 서로 겹치지 않는다:
//   MZOK_TOKEN          레지스트리(기기 주소) 읽기·쓰기 — 0.4.2 와 같다.
//   MZOK_CENTRAL_TOKEN  중앙 로그인: 중계 정책 새로 만들기만(create-only), 한 id 의 있음/출처 조회, 기기 한 건 조회,
//                       제 꼬리표 행의 15분 안 보상 삭제. 목록은 못 본다.
//   MZOK_OPERATOR_TOKEN 운영자: 중계 정책 덮어쓰기·폐기 표시·조회·목록. 중앙에는 두지 않는다.
// health 와 help(/api/help), 그리고 중계 /go/{id} 만 토큰 없이 답한다.
// 언제 무엇을 보낼지는 보내는 쪽(바로터널 등)이 정한다. 여기는 저장만 한다.
// 관리 페이지는 GitHub Pages(docs/)에 있고, 브라우저가 부를 수 있게 그 출처 하나에만 CORS 를 연다(중계 정책 경로는 빼고).

import { helpText } from "./help.js";

const VERSION = "0.5.0";
// "." 과 ".." 은 뺀다 — URL 파서(workerd·curl)가 점 세그먼트를 접어서 그 경로에는 닿을 수 없다.
const ID_RE = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/;
const KEY_RE = /^[\x21-\x7e]{32,256}$/;
const TAG_RE = /^[A-Za-z0-9_-]{8,64}$/;
// 32바이트의 표준 base64(패딩 포함 44자).
const KEK_RE = /^[A-Za-z0-9+/]{43}=$/;
const POLICY_PATH = /^\/v1\/relay-policies(?:\/|$)/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const PAGE_ORIGIN = "https://gbox3d.github.io";
const TOKEN_SCOPES = [["MZOK_TOKEN", "registry"], ["MZOK_CENTRAL_TOKEN", "central"], ["MZOK_OPERATOR_TOKEN", "operator"]];
const MISCONFIGURED = Symbol("misconfigured");
// 중앙의 보상 삭제는 제가 만든 행을 만든 뒤 이 시간 안에만 지운다.
const COMPENSATION_MS = 15 * 60 * 1000;
const kindSchemaReady = new WeakMap();
const policySchemaReady = new WeakMap();
// migrations/0004_relay_policies.sql 과 같은 문장이다(테스트가 두 스키마를 비교한다).
const POLICY_TABLES = [
  `CREATE TABLE IF NOT EXISTS relay_policies (
  id          TEXT PRIMARY KEY,
  key_ct      TEXT NOT NULL,
  key_iv      TEXT NOT NULL,
  key_sha256  TEXT NOT NULL,
  beacon_path TEXT NOT NULL,
  request_tag TEXT,
  scope       TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  revoked_at  INTEGER
)`,
  `CREATE TABLE IF NOT EXISTS relay_policy_log (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  id          TEXT NOT NULL,
  action      TEXT NOT NULL,
  beacon_path TEXT,
  key_sha12   TEXT,
  scope       TEXT NOT NULL,
  request_tag TEXT,
  at          INTEGER NOT NULL
)`,
];
// /go 는 문장 하나로 기기 행과 D1 정책을 함께 읽는다.
const RELAY_ROW = `SELECT d.url AS url, p.id AS policy_id, p.key_ct AS key_ct, p.key_iv AS key_iv, p.key_sha256 AS key_sha256,
  p.beacon_path AS beacon_path, p.revoked_at AS revoked_at
  FROM devices AS d LEFT JOIN relay_policies AS p ON p.id = d.id WHERE d.id = ?`;
let kekCache = { raw: null, key: null };
let relayFallbackLogged = false;
// 브라우저는 토큰 헤더를 다른 출처로 보내기 전에 OPTIONS 로 먼저 묻는다(preflight).
// 허락을 2시간(크롬 상한) 기억하게 해서, 그동안은 호출마다 1건만 나가게 한다.
const CORS = {
  "access-control-allow-origin": PAGE_ORIGIN,
  "access-control-allow-methods": "GET, PUT, DELETE",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-max-age": "7200",
};

export default {
  async fetch(request, env) {
    let res;
    try {
      res = await route(request, env);
    } catch (err) {
      // 원인은 응답이 아니라 로그로(`wrangler tail`) — 에러 문구를 밖에 보이지 않는다.
      console.error(err);
      res = fail(500, "internal", "서버 오류");
    }
    const pathname = new URL(request.url).pathname;
    if (pathname.startsWith("/go/")) {
      res.headers.set("cache-control", "no-store");
      res.headers.set("referrer-policy", "no-referrer");
    }
    // 에러도 CORS 헤더를 달아야 페이지가 401 같은 답을 읽는다. 중계 정책 경로는 어느 브라우저 페이지에도 열지 않는다.
    if (request.headers.get("origin") === PAGE_ORIGIN && !POLICY_PATH.test(pathname)) {
      for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
    }
    res.headers.append("vary", "Origin");
    return res;
  },
};

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method;

  // preflight 는 토큰 없이 온다 — 허락 여부(CORS 헤더)는 fetch() 가 붙인다. 다른 출처에는 헤더가 안 붙어 브라우저가 막는다.
  if (method === "OPTIONS") return new Response(null, { status: 204 });

  if (path === "/v1/health") {
    return method === "GET" ? ok({ name: "mzok", version: VERSION }) : notAllowed();
  }
  if (path === "/api/help") {
    if (method !== "GET") return notAllowed();
    // help 는 http 로도 열리지만 나머지는 https 만 받는다 — 로컬이 아니면 https 주소를 적어 준다.
    // (http 로 읽은 에이전트가 예시를 그대로 복사해 토큰을 평문으로 보내지 않게.)
    const base = LOCAL_HOSTS.has(url.hostname) ? url.origin : `https://${url.host}`;
    return new Response(helpText(base, VERSION), {
      headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store" },
    });
  }

  // workers.dev 는 http:// 도 받는다. 콜백의 code·state 도 보호해야 하므로 /go 보다 먼저 검사한다.
  if (isPlainHttp(request, url)) {
    return fail(403, "https_required", "https:// 로 부른다 — http 로는 인증 정보가 평문으로 지나간다");
  }

  // 공개 중계 — 신뢰 설정에 등록된 기기만, 현재 HTTPS 목적지의 소유 증명을 확인한 뒤 302 한다.
  // 왜: 퀵터널 주소는 재시작마다 바뀌는데, 바깥 시스템(중앙 SSO 의 콜백 등록, 책갈피)은 주소 하나를 정확히 박아야 한다.
  // 그래서 "안 바뀌는 주소"를 여기 하나 두고 경로·쿼리를 그대로 붙여 보낸다. 업무 트래픽은 지나가지 않는다 —
  // 브라우저는 302 를 한 번 따라간 뒤 터널 주소와 직접 말한다(방문마다 Workers 요청 1건).
  // 토큰이 없는 이유: 302 를 따라가는 것은 사람의 브라우저라 헤더를 실을 수 없다. 기기 ID 는 비밀이 아니고(보드·문서에 적힌다),
  // 드러나는 것은 주소뿐이며 그 주소의 서비스가 제 인증을 가진다(가져야 한다 — 터널 주소는 쓰는 순간 공개다).
  // 쿼리(SSO 의 code·state 등)는 검증 뒤에만 넘기고 기록하지 않는다. 업무 요청은 이곳을 통과하지 않는다.
  const g = url.pathname.match(/^\/go\/([^/]+)(\/.*)?$/);
  if (g) {
    if (method !== "GET" && method !== "HEAD") return notAllowed();
    if (!ID_RE.test(g[1])) return fail(400, "bad_id", "기기 ID 는 영문·숫자·. _ - 1~64자");
    return goDevice(env, g[1], g[2] || "/", url.search);
  }

  // 설정된 토큰 둘이 같으면 정책 경로와 중앙·운영자 범위만 닫는다. 레지스트리(keeper)는 그대로 돈다.
  const auth = await tokenScope(request, env);
  if ((auth.conflict && POLICY_PATH.test(url.pathname)) || auth.scope === MISCONFIGURED) {
    // 값은 남기지 않는다.
    console.error("mzok: two configured tokens are equal; relay policy routes and the central and operator scopes are closed");
    return fail(500, "misconfigured", "서버의 토큰 설정이 잘못되어 중계 정책 경로를 닫았다 — 운영자에게 알린다");
  }
  const scope = auth.scope;
  if (!scope) {
    return fail(401, "unauthorized", "Authorization: Bearer <토큰> 이 없거나 맞지 않다 — 사용법은 GET /api/help");
  }

  if (path === "/v1/devices") {
    if (method !== "GET") return notAllowed();
    if (scope !== "registry") return forbidden();
    await ensureDeviceKind(env.DB);
    return listDevices(env);
  }

  if (path === "/v1/relay-policies") {
    if (method !== "GET") return notAllowed();
    if (scope !== "operator") return forbidden();
    const store = await openStore(env);
    return store.error ?? listPolicies(env, store);
  }

  const p = path.match(/^\/v1\/relay-policies\/([^/]+)$/);
  if (p) {
    const id = p[1];
    if (!ID_RE.test(id)) return fail(400, "bad_id", "기기 ID 는 영문·숫자·. _ - 1~64자");
    if (!["GET", "PUT", "DELETE"].includes(method)) return notAllowed();
    if (scope !== "central" && scope !== "operator") return forbidden();
    const store = await openStore(env);
    if (store.error) return store.error;
    if (method === "GET") return getPolicy(env, id, scope, store);
    if (method === "PUT") return putPolicy(request, env, id, scope, store);
    return scope === "operator" ? revokePolicy(env, id, store) : compensatePolicy(env, id, url);
  }

  const m = path.match(/^\/v1\/devices\/([^/]+)$/);
  if (!m) return fail(404, "not_found", `${method} ${path} 는 없다 — 사용법은 GET /api/help`);
  // 경로 조각은 디코딩하지 않는다 — ID 는 인코딩이 필요 없는 글자뿐이고,
  // 디코딩은 잘못된 %이스케이프를 500 으로 만들기만 한다.
  const id = m[1];
  if (!ID_RE.test(id)) return fail(400, "bad_id", "기기 ID 는 영문·숫자·. _ - 1~64자");
  if (!["GET", "PUT", "DELETE"].includes(method)) return notAllowed();
  // 중앙은 등록 요청 카드에 보일 기기 한 건만 읽는다. 쓰기는 레지스트리 토큰만.
  if (scope !== "registry" && !(scope === "central" && method === "GET")) return forbidden();
  await ensureDeviceKind(env.DB);
  if (method === "GET") return getDevice(env, id);
  if (method === "PUT") return putDevice(request, env, id);
  if (method === "DELETE") return deleteDevice(env, id);
  return notAllowed();
}

// 해시끼리 비교한다 — 원문을 바로 비교하면 앞에서부터 틀린 자리에서 멈추는 시간 차로 토큰이 샐 여지가 있다.
// 비었거나 공백뿐인 바인딩은 설정되지 않은 것이다. 설정된 토큰 둘이 같으면(conflict) 중앙·운영자 범위는
// MISCONFIGURED 이고, MZOK_TOKEN 과 같은 값은 레지스트리 범위로만 본다 — keeper 가 멈추지 않게.
async function tokenScope(request, env) {
  const configured = [];
  for (const [binding, scope] of TOKEN_SCOPES) {
    const value = env[binding];
    if (typeof value === "string" && value.trim()) configured.push([await sha256hex(value), scope]);
  }
  const conflict = new Set(configured.map(([digest]) => digest)).size !== configured.length;
  const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  if (!m) return { conflict, scope: null };
  const presented = await sha256hex(m[1]);
  const matched = configured.filter(([digest]) => digest === presented).map(([, scope]) => scope);
  if (matched.includes("registry")) return { conflict, scope: "registry" };
  if (!matched.length) return { conflict, scope: null };
  return { conflict, scope: conflict ? MISCONFIGURED : matched[0] };
}

function isPlainHttp(request, url) {
  if (LOCAL_HOSTS.has(url.hostname)) return false;
  if (url.protocol === "http:") return true;
  return /"scheme"\s*:\s*"http"/.test(request.headers.get("cf-visitor") ?? "");
}

// D1 관리 API 없이도 기존 바인딩으로 필요한 열 하나를 추가한다. 인증된 레지스트리 요청만 호출한다.
function ensureDeviceKind(db) {
  let pending = kindSchemaReady.get(db);
  if (!pending) {
    pending = addDeviceKind(db).catch((error) => {
      kindSchemaReady.delete(db);
      throw error;
    });
    kindSchemaReady.set(db, pending);
  }
  return pending;
}

async function hasDeviceKind(db) {
  const { results } = await db.prepare("PRAGMA table_info(devices)").all();
  return results.some((column) => column.name === "kind");
}

async function addDeviceKind(db) {
  if (await hasDeviceKind(db)) return;
  try {
    await db.prepare("ALTER TABLE devices ADD COLUMN kind TEXT NOT NULL DEFAULT 'device' CHECK (kind IN ('device', 'service'))").run();
  } catch (error) {
    // 다른 isolate 가 먼저 추가했을 때만 다시 확인한다. 권한·저장소 등 다른 오류는 그대로 실패한다.
    const message = `${error?.message ?? error} ${error?.cause?.message ?? ""}`;
    if (!/duplicate column name:\s*kind\b/i.test(message) || !(await hasDeviceKind(db))) throw error;
  }
}

// 중계 정책 표는 인증된 정책 요청만 만든다(/go·health·help 는 스키마를 건드리지 않는다).
// 두 표를 한 batch(트랜잭션)로 만든다. IF NOT EXISTS 라 동시 isolate 가 같이 만들어도, 한쪽만 남은 상태에서
// 다시 불려도 나머지를 채운다. 실패한 promise 는 캐시하지 않는다.
function ensurePolicyStore(db) {
  let pending = policySchemaReady.get(db);
  if (!pending) {
    pending = db.batch(POLICY_TABLES.map((sql) => db.prepare(sql))).then(() => {}, (error) => {
      policySchemaReady.delete(db);
      throw error;
    });
    policySchemaReady.set(db, pending);
  }
  return pending;
}

async function listDevices(env) {
  const { results } = await env.DB.prepare("SELECT * FROM devices WHERE kind = 'device' ORDER BY id").all();
  return ok({ devices: results.map(present) });
}

async function getDevice(env, id) {
  const row = await env.DB.prepare("SELECT * FROM devices WHERE id = ?").bind(id).first();
  return row ? ok({ device: present(row) }) : fail(404, "no_device", `${id} 는 없다`);
}

// 주소 갱신 토큰은 목적지의 신원을 보장하지 않는다. 증명 키는 D1 정책(KEK 로 암호화) 또는 옛 Worker secret 에 둔다.
// D1 행이 있으면 그것만 쓴다(폐기 표시면 503, 옛 secret 으로 돌아가지 않는다). 행이 없을 때만 secret 을 본다.
async function goDevice(env, id, rest, search) {
  const row = await relayRow(env.DB, id);
  if (!row) return fail(404, "no_device", `${id} 는 없다`);
  const policy = row.policy_id == null ? relayPolicy(env, id) : await storedPolicy(env, id, row);
  if (!policy) return fail(503, "relay_unconfigured", "이 기기의 중계 신뢰 설정이 없다");
  if (!(await provesOrigin(row.url, policy))) {
    return fail(502, "relay_unverified", "HTTPS 목적지의 소유 증명을 확인하지 못했다");
  }
  return new Response(null, {
    status: 302,
    headers: { location: row.url + rest + search, "cache-control": "no-store" },
  });
}

// 정책 표가 아직 없거나 열이 다른 D1 에서는 0.4.2 의 문장으로 읽는다 — /go 가 모든 id 에 500 을 내지 않게.
// isolate 마다 한 번만, 값 없이 남긴다.
async function relayRow(db, id) {
  try {
    return await db.prepare(RELAY_ROW).bind(id).first();
  } catch (error) {
    if (!/no such (?:table|column)/i.test(`${error?.message ?? error} ${error?.cause?.message ?? ""}`)) throw error;
    if (!relayFallbackLogged) {
      relayFallbackLogged = true;
      console.error("mzok: relay_policies is missing or has other columns; /go reads the device record as 0.4.2 did");
    }
    return db.prepare("SELECT * FROM devices WHERE id = ?").bind(id).first();
  }
}

async function storedPolicy(env, id, row) {
  if (row.revoked_at != null) return null;
  const policy = await openPolicy(await policyKek(env), id, row);
  if (!policy) console.error(`mzok: the D1 relay policy of ${id} cannot be used (key store or row); answering relay_unconfigured`);
  return policy;
}

// 옛 secret: 없으면 {}, JSON 객체가 아니면 null(읽을 수 없음). /go 는 null 을 0.4.2 처럼 "정책 없음"으로 본다.
function secretPolicies(env) {
  if (env.MZOK_RELAY_POLICIES === undefined || env.MZOK_RELAY_POLICIES === null) return {};
  try {
    const policies = JSON.parse(env.MZOK_RELAY_POLICIES);
    return policies && typeof policies === "object" && !Array.isArray(policies) ? policies : null;
  } catch {
    return null;
  }
}

function relayPolicy(env, id) {
  return secretEntry(secretPolicies(env), id);
}

function secretEntry(policies, id) {
  if (!policies || !Object.hasOwn(policies, id)) return null;
  const policy = policies[id];
  if (!policy || typeof policy.key !== "string" || !KEY_RE.test(policy.key)) return null;
  if (!validBeaconPath(policy.beaconPath)) return null;
  return policy;
}

function validBeaconPath(path) {
  if (typeof path !== "string" || !/^\/(?!\/)[A-Za-z0-9/_~.-]+$/.test(path)) return false;
  try {
    return new URL(path, "https://example.invalid").pathname === path;
  } catch {
    return false;
  }
}

async function provesOrigin(raw, policy) {
  try {
    const origin = new URL(raw);
    // 기존 레지스트리는 http·하위 경로도 저장하지만, 인증 중계는 정규형 HTTPS origin 만 쓴다.
    if (origin.protocol !== "https:" || origin.origin !== raw) return false;
    const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
    // 수신한 code/state 및 인증 헤더는 증명 요청에 싣지 않는다. 응답 리다이렉트도 따라가지 않는다.
    const response = await fetch(`${raw}${policy.beaconPath}?n=${nonce}`, {
      redirect: "manual", signal: AbortSignal.timeout(3000), headers: { accept: "application/json" },
    });
    if (response.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) return false;
    const proof = await smallJson(response);
    if (typeof proof?.mac !== "string" || !/^[0-9a-f]{64}$/.test(proof.mac)) return false;
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", encoder.encode(policy.key), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const signature = Uint8Array.from(proof.mac.match(/../g), (pair) => parseInt(pair, 16));
    return await crypto.subtle.verify("HMAC", key, signature, encoder.encode(`${nonce}|${origin.origin}`));
  } catch {
    return false;
  }
}

async function smallJson(response) {
  if (!response.body || Number(response.headers.get("content-length")) > 1024) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 1024) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function putDevice(request, env, id) {
  let body = null;
  try {
    body = await request.json();
  } catch {
    // 아래 url 검사에서 bad_url 로 떨어진다
  }
  const target = tunnelUrl(body?.url);
  if (!target) {
    return fail(400, "bad_url", '본문은 {"url": "https://..."} — 공백·계정·?쿼리·#조각 없는 http(s) 절대 주소');
  }
  const hasKind = Object.hasOwn(body, "kind");
  if (hasKind && body.kind !== "device" && body.kind !== "service") {
    return fail(400, "bad_kind", 'kind 는 "device" 또는 "service"');
  }
  // 기존 게시기는 url 만 보낸다. 분류가 생략된 갱신은 현재 분류를 보존하고 새 행만 device 로 만든다.
  const row = await env.DB.prepare(
    `INSERT INTO devices (id, url, updated_at, kind) VALUES (?1, ?2, ?3, COALESCE(?4, 'device'))
     ON CONFLICT(id) DO UPDATE SET url = excluded.url, updated_at = excluded.updated_at,
       kind = COALESCE(?4, devices.kind)
     RETURNING *`,
  ).bind(id, target, Date.now(), hasKind ? body.kind : null).first();
  return ok({ device: present(row) });
}

async function deleteDevice(env, id) {
  const { meta } = await env.DB.prepare("DELETE FROM devices WHERE id = ?").bind(id).run();
  return ok({ deleted: meta.changes > 0 });
}

// ----- 중계 정책 (0.5.0) -----
// 키는 MZOK_POLICY_KEK 아래 AES-GCM 암호문(AAD = id, 쓰기마다 새 12바이트 IV)과 key_sha256 으로만 둔다.
// 어느 답에도 키·암호문·전체 해시는 나가지 않는다(앞 12자 keySha12 만). 쓰기마다 relay_policy_log 에 한 줄,
// 범위(scope)는 본문이 아니라 맞은 토큰에서 온다.

async function policyKek(env) {
  const raw = typeof env.MZOK_POLICY_KEK === "string" ? env.MZOK_POLICY_KEK.trim() : "";
  if (!KEK_RE.test(raw)) return null;
  if (kekCache.raw !== raw) {
    const key = await crypto.subtle.importKey("raw", fromBase64(raw), "AES-GCM", false, ["encrypt", "decrypt"]);
    kekCache = { raw, key };
  }
  return kekCache.key;
}

// 정책 경로의 공통 준비: 키 저장소(KEK), 읽을 수 있는 옛 secret, 그다음에야 표를 만든다.
async function openStore(env) {
  const kek = await policyKek(env);
  if (!kek) return { error: fail(503, "policy_store_unconfigured", "중계 정책 저장소의 키(MZOK_POLICY_KEK)가 없거나 형식이 틀렸다") };
  // 옛 secret 을 읽지 못하면 "있다/없다"를 가릴 수 없다 — create-only 와 폐기 표시가 틀리지 않게 닫는다.
  const secret = secretPolicies(env);
  if (!secret) return { error: fail(503, "policy_secret_unreadable", "MZOK_RELAY_POLICIES 가 JSON 객체가 아니다") };
  await ensurePolicyStore(env.DB);
  return { kek, secret };
}

async function sealKey(kek, id, key) {
  const encoder = new TextEncoder();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(id) }, kek, encoder.encode(key));
  return { keyCt: toBase64(new Uint8Array(ct)), keyIv: toBase64(iv) };
}

async function openKey(kek, id, row) {
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(row.key_iv), additionalData: new TextEncoder().encode(id) }, kek, fromBase64(row.key_ct),
    );
    return new TextDecoder("utf-8", { fatal: true }).decode(plain);
  } catch {
    return null;
  }
}

// 살아 있는 D1 행을 지금의 KEK 로 열어 /go 가 쓸 정책으로 만든다. 열리지 않으면(다른 KEK, 옮겨진 암호문, 폐기 표시) null.
async function openPolicy(kek, id, row) {
  if (!kek || row.revoked_at != null) return null;
  const key = await openKey(kek, id, row);
  if (!key || !KEY_RE.test(key) || !validBeaconPath(row.beacon_path) || (await sha256hex(key)) !== row.key_sha256) return null;
  return { key, beaconPath: row.beacon_path };
}

const toBase64 = (bytes) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

function readPolicy(db, id) {
  return db.prepare("SELECT * FROM relay_policies WHERE id = ?").bind(id).first();
}

// 운영자 전용. usable 은 지금의 KEK 로 실제로 열리는지(옛 secret 항목은 형식이 맞는지)다.
async function listPolicies(env, { kek, secret }) {
  const { results } = await env.DB.prepare("SELECT * FROM relay_policies ORDER BY id").all();
  const policies = [];
  for (const row of results) policies.push(presentPolicy(row, Boolean(await openPolicy(kek, row.id, row))));
  const stored = new Set(results.map((row) => row.id));
  for (const id of Object.keys(secret)) {
    if (!stored.has(id)) policies.push(presentSecret(id, secret));
  }
  policies.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return ok({ policies });
}

// 운영자는 전체를, 중앙은 있는지와 출처만 본다(제가 만든 행이면 꼬리표와 keySha12 도).
async function getPolicy(env, id, scope, { kek, secret }) {
  const row = await readPolicy(env.DB, id);
  if (scope === "central") {
    if (row) {
      const own = row.scope === "central" ? { requestTag: row.request_tag, keySha12: row.key_sha256.slice(0, 12) } : {};
      return ok({ id, exists: true, source: "d1", ...own });
    }
    const inSecret = Object.hasOwn(secret, id);
    return ok({ id, exists: inSecret, source: inSecret ? "secret" : null });
  }
  if (row) return ok({ policy: presentPolicy(row, Boolean(await openPolicy(kek, id, row))) });
  return Object.hasOwn(secret, id) ? ok({ policy: presentSecret(id, secret) }) : noPolicy(id);
}

// 중앙: 새로 만들기만. D1 행(폐기 표시 포함)이나 옛 secret 항목이 있으면 409 — 같은 키·꼬리표·경로의 제 행이면 같은 200.
// 운영자: 덮어쓰기(폐기 표시도 지운다), 분류 무관.
async function putPolicy(request, env, id, scope, { kek, secret }) {
  let body = null;
  try {
    body = await request.json();
  } catch {
    // 아래에서 bad_body
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return fail(400, "bad_body", '본문은 {"key": "...", "beaconPath": "/...", "requestTag": "..."} JSON 객체');
  }
  if (typeof body.key !== "string" || !KEY_RE.test(body.key)) {
    return fail(400, "bad_key", "key 는 공백 없는 출력 가능 ASCII 32~256자");
  }
  if (!validBeaconPath(body.beaconPath)) {
    return fail(400, "bad_beacon_path", "beaconPath 는 / 로 시작하는 정규형 경로(영문·숫자·/ _ ~ . -, 점 세그먼트·쿼리 없이)");
  }
  const hasTag = Object.hasOwn(body, "requestTag");
  if (hasTag && (typeof body.requestTag !== "string" || !TAG_RE.test(body.requestTag))) {
    return fail(400, "bad_request_tag", "requestTag 는 영문·숫자·_ - 8~64자");
  }
  const tag = hasTag ? body.requestTag : null;
  if (scope === "central" && !tag) {
    return fail(400, "bad_request_tag", "중앙의 쓰기는 보상 삭제에 쓸 requestTag 를 싣는다");
  }
  const db = env.DB;
  const keySha = await sha256hex(body.key);
  // 같은 요청의 반복: 살아 있는 중앙 행, 같은 키, 같은 꼬리표, 같은 경로. 열리지 않는 행이면 200 이 아니라 409.
  const repeat = async (row) => {
    if (row.revoked_at != null || row.scope !== "central" || row.key_sha256 !== keySha || row.request_tag !== tag
      || row.beacon_path !== body.beaconPath) return policyExists(id);
    if (!(await openPolicy(kek, id, row))) {
      return fail(409, "policy_unusable", `${id} 의 정책은 지금의 키 저장소로 열리지 않는다 — 운영자가 다시 쓴다`);
    }
    return ok({ policy: presentPolicy(row, true), created: false });
  };
  if (scope === "central") {
    // 답을 잃은 재시도가 먼저다: 그사이 keeper 가 분류를 바꿔도 같은 200 을 받는다.
    const existing = await readPolicy(db, id);
    if (existing) return repeat(existing);
    if (Object.hasOwn(secret, id)) return policyExists(id);
    // 분류(kind)는 레지스트리 토큰이면 누구나 바꾼다 — 권한 경계가 아니라 실수를 막는 확인이다.
    await ensureDeviceKind(db);
    const device = await db.prepare("SELECT kind FROM devices WHERE id = ?").bind(id).first();
    if (!device) return fail(404, "no_device", `${id} 는 없다`);
    if (device.kind !== "service") return fail(409, "not_a_service", `${id} 는 서비스로 등록된 주소가 아니다`);
  }
  const { keyCt, keyIv } = await sealKey(kek, id, body.key);
  const at = Date.now();
  const upsert = scope === "operator";
  // 기록과 쓰기는 한 트랜잭션(batch)이다. 기록이 먼저 쓰기 전 상태로 create/replace 를 정하고,
  // 중앙의 쓰기가 동시 요청에 밀려 일어나지 않으면 기록도 남지 않는다.
  const [logged, written] = await db.batch([
    db.prepare(`INSERT INTO relay_policy_log (id, action, beacon_path, key_sha12, scope, request_tag, at)
      SELECT ?1, CASE WHEN EXISTS (SELECT 1 FROM relay_policies WHERE id = ?1) THEN 'replace' ELSE 'create' END, ?2, ?3, ?4, ?5, ?6
      WHERE ?7 OR NOT EXISTS (SELECT 1 FROM relay_policies WHERE id = ?1)
      RETURNING action`).bind(id, body.beaconPath, keySha.slice(0, 12), scope, tag, at, upsert ? 1 : 0),
    db.prepare(`INSERT INTO relay_policies (id, key_ct, key_iv, key_sha256, beacon_path, request_tag, scope, created_at, revoked_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL)
      ON CONFLICT(id) DO ${upsert
        ? `UPDATE SET key_ct = excluded.key_ct, key_iv = excluded.key_iv, key_sha256 = excluded.key_sha256,
          beacon_path = excluded.beacon_path, request_tag = excluded.request_tag, scope = excluded.scope,
          created_at = excluded.created_at, revoked_at = NULL`
        : "NOTHING"}
      RETURNING *`).bind(id, keyCt, keyIv, keySha, body.beaconPath, tag, scope, at),
  ]);
  const row = written.results[0];
  if (row) return ok({ policy: presentPolicy(row, true), created: logged.results[0]?.action === "create" });
  // 다른 요청이 같은 id 를 먼저 만들었다(동시 요청). 같은 요청의 반복이면 같은 200.
  const again = await readPolicy(db, id);
  return again ? repeat(again) : policyExists(id);
}

// 운영자의 삭제는 폐기 표시(revoked_at)다. 옛 secret 에만 있는 id 에도 표시를 남겨 /go 가 secret 으로 돌아가지 않게 한다.
// 키 암호문은 지우고, 목록에서 알아볼 수 있게 key_sha256 과 beacon_path 는 남긴다. created_at 은 표시한 시각이다.
// 기록의 beacon_path·key_sha12 는 같은 트랜잭션 안에서, 표시가 덮는 바로 그 행에서 읽는다.
async function revokePolicy(env, id, { secret }) {
  const db = env.DB;
  const existing = await readPolicy(db, id);
  if (!existing && !Object.hasOwn(secret, id)) return noPolicy(id);
  if (existing && existing.revoked_at != null) return ok({ policy: presentPolicy(existing, false), revoked: false });
  const secretPath = validBeaconPath(secret[id]?.beaconPath) ? secret[id].beaconPath : "";
  const at = Date.now();
  const [, written] = await db.batch([
    db.prepare(`INSERT INTO relay_policy_log (id, action, beacon_path, key_sha12, scope, request_tag, at)
      SELECT ?1, 'revoke',
        NULLIF(COALESCE((SELECT beacon_path FROM relay_policies WHERE id = ?1), ?2), ''),
        NULLIF((SELECT substr(key_sha256, 1, 12) FROM relay_policies WHERE id = ?1), ''),
        'operator', NULL, ?3
      WHERE NOT EXISTS (SELECT 1 FROM relay_policies WHERE id = ?1 AND revoked_at IS NOT NULL)`).bind(id, secretPath, at),
    db.prepare(`INSERT INTO relay_policies (id, key_ct, key_iv, key_sha256, beacon_path, request_tag, scope, created_at, revoked_at)
      VALUES (?1, '', '', '', ?2, NULL, 'operator', ?3, ?3)
      ON CONFLICT(id) DO UPDATE SET key_ct = '', key_iv = '', request_tag = NULL, scope = 'operator',
        created_at = excluded.created_at, revoked_at = excluded.revoked_at
      WHERE relay_policies.revoked_at IS NULL
      RETURNING *`).bind(id, secretPath, at),
  ]);
  const row = written.results[0];
  return ok({ policy: presentPolicy(row ?? await readPolicy(db, id), false), revoked: Boolean(row) });
}

// 중앙의 삭제는 보상(compensation)뿐이다: 제가 그 꼬리표로 만든 살아 있는 행을, 만든 지 15분 안에만 지운다.
// 그 밖은 모두 같은 404. 기한이 없으면 지우고 다시 만들기로 중앙이 만든 모든 정책을 바꿔 쓸 수 있다.
async function compensatePolicy(env, id, url) {
  const tag = url.searchParams.get("requestTag");
  if (!tag || !TAG_RE.test(tag)) return noPolicy(id);
  const db = env.DB;
  const now = Date.now();
  const own = "id = ?1 AND scope = 'central' AND request_tag = ?2 AND revoked_at IS NULL AND created_at >= ?3";
  const [, removed] = await db.batch([
    db.prepare(`INSERT INTO relay_policy_log (id, action, beacon_path, key_sha12, scope, request_tag, at)
      SELECT id, 'compensate', beacon_path, substr(key_sha256, 1, 12), 'central', request_tag, ?4
      FROM relay_policies WHERE ${own}`).bind(id, tag, now - COMPENSATION_MS, now),
    db.prepare(`DELETE FROM relay_policies WHERE ${own}`).bind(id, tag, now - COMPENSATION_MS),
  ]);
  return removed.meta.changes > 0 ? ok({ deleted: true }) : noPolicy(id);
}

function presentPolicy(row, usable) {
  return {
    id: row.id,
    beaconPath: row.beacon_path || null,
    source: "d1",
    keySha12: row.key_sha256 ? row.key_sha256.slice(0, 12) : null,
    requestTag: row.request_tag ?? null,
    scope: row.scope,
    createdAt: new Date(row.created_at).toISOString(),
    revokedAt: row.revoked_at == null ? null : new Date(row.revoked_at).toISOString(),
    usable,
  };
}

function presentSecret(id, secret) {
  const entry = secret[id];
  return {
    id, beaconPath: validBeaconPath(entry?.beaconPath) ? entry.beaconPath : null, source: "secret",
    keySha12: null, requestTag: null, scope: null, createdAt: null, revokedAt: null, usable: Boolean(secretEntry(secret, id)),
  };
}

// 검사한 값과 저장하는 값이 같아야 한다. URL 파서는 탭·줄바꿈을 말없이 지우고 `https:host` 같은
// 모양도 고쳐서 받으므로, 원문이 아니라 **파싱된 정규형**을 저장한다. 공백·제어문자는 아예 받지 않는다.
function tunnelUrl(raw) {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  const s = raw.trim();
  if (/[\s\x00-\x1f\x7f]/.test(s)) return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  // 기준 주소에는 계정·쿼리·조각이 붙을 일이 없다 — 붙어 있으면 `${url}/api/...` 가 깨진다.
  if (u.username || u.password || u.search || u.hash) return null;
  // 뒤따르는 / 를 떼 둔다 — 쓰는 쪽이 `${url}/api/...` 로 붙일 때 // 가 생기지 않게.
  return u.origin + u.pathname.replace(/\/+$/, "");
}

function present(row) {
  return { id: row.id, url: row.url, updatedAt: new Date(row.updated_at).toISOString(), kind: row.kind };
}

async function sha256hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

const ok = (body) => json(200, { ok: true, ...body });
const fail = (status, error, message) => json(status, { ok: false, error, message });
const notAllowed = () => fail(405, "method_not_allowed", "이 경로에서 받지 않는 메서드다");
const forbidden = () => fail(403, "forbidden_scope", "이 토큰의 범위 밖 경로다 — 범위는 GET /api/help");
const noPolicy = (id) => fail(404, "no_policy", `${id} 의 중계 정책이 없다`);
const policyExists = (id) => fail(409, "policy_exists", `${id} 에는 이미 중계 정책(또는 폐기 표시)이 있다`);
