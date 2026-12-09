// MZOK — 기기 ID → 주소. 같은 ID 로 넣으면 덮어쓰고, 없으면 새로 만든다. 목록을 본다.
//
// 토큰은 하나다(Worker secret MZOK_TOKEN) — 읽기·쓰기 모두. health 와 help(/api/help), 그리고 중계 /go/{id} 만 토큰 없이 답한다.
// 언제 무엇을 보낼지는 보내는 쪽(바로터널 등)이 정한다. 여기는 저장만 한다.
// 관리 페이지는 GitHub Pages(docs/)에 있고, 브라우저가 부를 수 있게 그 출처 하나에만 CORS 를 연다.

import { helpText } from "./help.js";

const VERSION = "0.6.0";
// "." 과 ".." 은 뺀다 — URL 파서(workerd·curl)가 점 세그먼트를 접어서 그 경로에는 닿을 수 없다.
const ID_RE = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const PAGE_ORIGIN = "https://gbox3d.github.io";
const kindSchemaReady = new WeakMap();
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
    if (new URL(request.url).pathname.startsWith("/go/")) {
      res.headers.set("cache-control", "no-store");
      res.headers.set("referrer-policy", "no-referrer");
    }
    // 에러도 CORS 헤더를 달아야 페이지가 401 같은 답을 읽는다.
    if (request.headers.get("origin") === PAGE_ORIGIN) {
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

  if (!(await authorized(request, env))) {
    return fail(401, "unauthorized", "Authorization: Bearer <토큰> 이 없거나 맞지 않다 — 사용법은 GET /api/help");
  }

  if (path === "/v1/devices") {
    if (method !== "GET") return notAllowed();
    await ensureDeviceKind(env.DB);
    return listDevices(env);
  }

  const m = path.match(/^\/v1\/devices\/([^/]+)$/);
  if (!m) return fail(404, "not_found", `${method} ${path} 는 없다 — 사용법은 GET /api/help`);
  // 경로 조각은 디코딩하지 않는다 — ID 는 인코딩이 필요 없는 글자뿐이고,
  // 디코딩은 잘못된 %이스케이프를 500 으로 만들기만 한다.
  const id = m[1];
  if (!ID_RE.test(id)) return fail(400, "bad_id", "기기 ID 는 영문·숫자·. _ - 1~64자");
  if (!["GET", "PUT", "DELETE"].includes(method)) return notAllowed();
  await ensureDeviceKind(env.DB);
  if (method === "GET") return getDevice(env, id);
  if (method === "PUT") return putDevice(request, env, id);
  if (method === "DELETE") return deleteDevice(env, id);
  return notAllowed();
}

// 해시끼리 비교한다 — 원문을 바로 비교하면 앞에서부터 틀린 자리에서 멈추는 시간 차로 토큰이 샐 여지가 있다.
async function authorized(request, env) {
  const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  if (!m || !env.MZOK_TOKEN) return false;
  return (await sha256hex(m[1])) === (await sha256hex(env.MZOK_TOKEN));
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

async function listDevices(env) {
  const { results } = await env.DB.prepare("SELECT * FROM devices WHERE kind = 'device' ORDER BY id").all();
  return ok({ devices: results.map(present) });
}

async function getDevice(env, id) {
  const row = await env.DB.prepare("SELECT * FROM devices WHERE id = ?").bind(id).first();
  return row ? ok({ device: present(row) }) : fail(404, "no_device", `${id} 는 없다`);
}

// 주소 갱신 토큰은 목적지의 신원을 보장하지 않는다. 증명 키는 별도 Worker secret 에 둔다.
async function goDevice(env, id, rest, search) {
  const row = await env.DB.prepare("SELECT * FROM devices WHERE id = ?").bind(id).first();
  if (!row) return fail(404, "no_device", `${id} 는 없다`);
  const policy = relayPolicy(env, id);
  if (!policy) return fail(503, "relay_unconfigured", "이 기기의 중계 신뢰 설정이 없다");
  if (!(await provesOrigin(row.url, policy))) {
    return fail(502, "relay_unverified", "HTTPS 목적지의 소유 증명을 확인하지 못했다");
  }
  return new Response(null, {
    status: 302,
    headers: { location: row.url + rest + search, "cache-control": "no-store" },
  });
}

function relayPolicy(env, id) {
  try {
    const policies = JSON.parse(env.MZOK_RELAY_POLICIES);
    if (!policies || typeof policies !== "object" || Array.isArray(policies) || !Object.hasOwn(policies, id)) return null;
    const policy = policies[id];
    if (!policy || typeof policy.key !== "string" || !/^[\x21-\x7e]{32,256}$/.test(policy.key)) return null;
    if (typeof policy.beaconPath !== "string" || !/^\/(?!\/)[A-Za-z0-9/_~.-]+$/.test(policy.beaconPath)) return null;
    if (new URL(policy.beaconPath, "https://example.invalid").pathname !== policy.beaconPath) return null;
    return policy;
  } catch {
    return null;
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
