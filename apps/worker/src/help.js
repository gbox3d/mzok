// GET /api/help — AI 에이전트용 사용 설명. 팀의 다른 서버(/memo/api/help, /calory/api/help)와 같은 관례:
// 토큰 없이 열리고, text/markdown, 영어(읽는 쪽이 기계다), 서버 주소·버전은 요청마다 계산해 넣는다.
export function helpText(origin, version) {
  return `# MZOK — device id → URL registry

A tiny key-value service: each **device id** maps to **one URL** — typically the current Cloudflare
quick-tunnel address of that device, which changes every time its tunnel restarts. Writers PUT the
latest URL under their id; readers GET it. MZOK stores discovery URLs. It does not open or watch tunnels; whoever sends (for example
baro_tunnel) decides when to send. The optional public relay verifies destination ownership before
redirecting a browser; it never proxies service pages, images or business API traffic. Since 0.5.0 the
relay's trust policies live in D1 and are written through \`/v1/relay-policies\` with their own tokens.

This document is English-only on purpose: its reader is a machine.

## This server, right now

- Base URL: \`${origin}\`
- Version: \`${version}\`

## Auth

Send \`Authorization: Bearer <token>\` on every route except \`GET /api/help\`, \`GET /v1/health\` and the
public redirect \`GET /go/{id}\`. There are **three tokens**, each a Worker secret with its own scope:

| Scope | Worker secret | Held by | Routes |
|---|---|---|---|
| registry | \`MZOK_TOKEN\` | keepers, publishers, the admin page | every \`/v1/devices\` route (unchanged since 0.4.2) |
| central | \`MZOK_CENTRAL_TOKEN\` | the central login service only | \`PUT /v1/relay-policies/{id}\` create-only, \`GET /v1/relay-policies/{id}\` (exists and source only), \`DELETE /v1/relay-policies/{id}?requestTag=\` of its own tagged row within 15 minutes, \`GET /v1/devices/{id}\`. No list |
| operator | \`MZOK_OPERATOR_TOKEN\` | the owner and reviewed scripts; never on the central | \`PUT /v1/relay-policies/{id}\` upsert, \`DELETE /v1/relay-policies/{id}\` tombstone, \`GET /v1/relay-policies\`, \`GET /v1/relay-policies/{id}\` |

- A token that matches none of them answers 401 \`unauthorized\`. A known token on a route outside its scope
  answers 403 \`forbidden_scope\`.
- An empty or whitespace-only token binding counts as unset.
- If any two configured tokens are equal, MZOK cannot tell those scopes apart. Until the operator sets distinct
  values, every relay policy route answers 500 \`misconfigured\` to every caller, and so does any request carrying
  the central or operator token. Registry routes keep working: a value equal to \`MZOK_TOKEN\` is taken as the
  registry token only, so keepers do not stop. The log line carries no value.
- No route issues tokens: if you have none, stop and ask your user for it — do not guess or search for one.
  AI sessions never hold the central or operator token.
- Never commit the token, never put it in a URL, a log line or a web page.
- **HTTPS only.** A plain \`http://\` request (other than help/health) is refused with 403
  \`https_required\` before the token is checked — but it has already crossed the network in clear,
  so treat a token sent that way as leaked and tell your user.

## Routes

| Method and path | Body | Answer |
|---|---|---|
| \`PUT /v1/devices/{id}\` | \`{"url": "https://..."}\` | **Upsert**: overwrites the id if it exists, creates it otherwise → \`{"ok":true,"device":{...}}\` |
| \`GET /v1/devices\` | — | \`{"ok":true,"devices":[...]}\`, **device entries only**, sorted by id in byte order (upper case before lower case) |
| \`GET /v1/devices/{id}\` | — | \`{"ok":true,"device":{...}}\`, or 404 \`no_device\` |
| \`DELETE /v1/devices/{id}\` | — | \`{"ok":true,"deleted":true}\` — idempotent: \`false\` if it was not there |
| \`GET /go/{id}[/{path}]\` | — | **302** to a configured device's proven HTTPS origin + path + query, unchanged — no browser token. One fixed address for things that must register exactly one URL (an SSO callback, a bookmark) while the tunnel hostname changes; the browser follows once and then talks to the tunnel directly. 404 \`no_device\` if the id is unknown |
| \`PUT /v1/relay-policies/{id}\` | \`{"key": "...", "beaconPath": "/...", "requestTag": "..."}\` | central: **create-only**; operator: **upsert**. → \`{"ok":true,"policy":{...},"created":<bool>}\`. See *Relay policies* |
| \`GET /v1/relay-policies\` | — | operator only: \`{"ok":true,"policies":[...]}\`, D1 rows and secret-only ids, sorted by id |
| \`GET /v1/relay-policies/{id}\` | — | operator: \`{"ok":true,"policy":{...}}\`, or 404 \`no_policy\`; central: \`{"ok":true,"id":"...","exists":<bool>,"source":<source>}\`. See *Relay policies* |
| \`DELETE /v1/relay-policies/{id}\` | — | operator: tombstone → \`{"ok":true,"policy":{...},"revoked":<bool>}\`; central: \`?requestTag=<its tag>\` hard-deletes its own row → \`{"ok":true,"deleted":true}\` |
| \`GET /v1/health\` | — | \`{"ok":true,"name":"mzok","version":"${version}"}\` — no token |
| \`GET /api/help\` | — | this document — no token |

Every success is HTTP 200 with \`"ok":true\`; a device PUT does not tell whether it created or overwrote
(a policy PUT does, in \`created\`).
A device is \`{"id": "pi-01", "url": "https://abc.trycloudflare.com", "updatedAt": "<ISO-8601>", "kind": "device"}\`.
\`updatedAt\` is when that id was last PUT (server clock). It tells you when the URL was last *sent*,
not whether it still answers.

## Device list and compatibility address records

The portal and \`GET /v1/devices\` list physical-device records only. Version 0.4.2
adds persisted \`kind\`, exactly \`device\` or \`service\`. Existing fixed-address
consumers may keep keyed compatibility records using \`PUT /v1/devices/{id}\`
with \`{"url":"https://...","kind":"service"}\`; these never appear in the device
list. Individual GET and the ownership-verified relay keep working by ID.
There is no service catalog or service traffic proxy in this list.

A newly inserted URL-only record defaults to \`device\` for older device publishers.
On updates, omitted \`kind\` preserves the existing classification: a legacy
heartbeat cannot turn a service back into a device. Service publishers must send
\`kind: "service"\` so classification also survives deletion and re-creation.
Classification is explicit stored data, never inferred from an ID prefix or a
hardcoded service-name list. An invalid kind returns 400 \`bad_kind\`.

The first authenticated registry request adds the classification column when
upgrading an older database, using only its existing bound database. It preserves
all existing records. Public relay, health and unauthorized requests do not
perform schema initialization. For fresh deployments, normal migration0003 also
creates this column; do not reapply its ALTER after automatic initialization.

## Rules

- **id**: \`[A-Za-z0-9._-]\`, 1–64 characters, not \`.\` or \`..\`. Case-sensitive. Never percent-encode it.
- **url**: absolute \`http://\` or \`https://\`, at most 2048 characters, with no whitespace or control
  characters inside it (surrounding whitespace is trimmed), no \`user:pass@\`, no \`?query\` and no \`#fragment\`.
- The url is stored in **canonical form** — what a WHATWG URL parser makes of it, minus the trailing \`/\`:
  lowercase scheme and host, default port dropped, \`.\`/\`..\` segments resolved.
  \`https://ABC.trycloudflare.com:443/\` is stored as \`https://abc.trycloudflare.com\`. Use the \`url\` from the
  response, not the one you sent, and build requests as \`\${url}/api/...\`.
- **One namespace.** Any registry-token holder can overwrite or delete any id. Choose ids that will not collide
  with other writers (for example \`<host>-<port>\`), and never write an id you do not own.
- **A stored URL can be dead** — a tunnel that died without a DELETE leaves its last URL behind.
  Probe it before you rely on it.
- **\`/go/{id}\` is public.** Anyone who knows an id learns that device's current url. The service behind the
  tunnel must carry its own authentication (it must anyway — a tunnel url is public from the first use); the
  redirect passes the query through untouched only after fresh ownership proof, and never logs it.
  It returns no Location on a missing policy or failed proof. The response uses no-store and no-referrer.
- **Relay trust is separate from discovery.** A shared registry token may change a URL but cannot
  authorize its new owner to receive a callback. Only the central (create-only) and the operator can set
  relay trust policies, through \`/v1/relay-policies\` with their own tokens.

## Relay policies (0.5.0)

A relay policy is the proof key and beacon path that \`/go/{id}\` checks before it redirects.

**Body** of \`PUT /v1/relay-policies/{id}\`, a JSON object:

- \`key\`: printable ASCII without spaces, 32–256 characters (\`[\\x21-\\x7e]\`). Use an independent random value per id;
  never reuse a token or the service's SSO client secret.
- \`beaconPath\`: starts with \`/\`, not \`//\`; only \`A-Z a-z 0-9 / _ ~ . -\`; no \`.\` or \`..\` segments, no query.
- \`requestTag\`: \`[A-Za-z0-9_-]\`, 8–64 characters. Optional for the operator. **Required for the central**,
  which sends the id of the registration request it is serving.

Other fields are ignored. In particular the scope always comes from the token, never from the body.

**Central (create-only).** Its PUT is checked in this order:
1. A retry is safe: the same id with the same key, the same \`requestTag\` and the same \`beaconPath\` on an active
   row the central created answers 200 again with \`"created":false\` and writes nothing. This comes before the
   registry check, so a lost-answer retry gets its 200 even if a keeper re-published the record meanwhile.
   If that row cannot be opened with the current key store, the answer is 409 \`policy_unusable\`, never 200.
2. The id must have no policy yet: no D1 row, no tombstone and no entry in the older Worker secret
   \`MZOK_RELAY_POLICIES\`. Otherwise 409 \`policy_exists\`.
3. The device record must exist (404 \`no_device\`) and have \`kind: "service"\` (409 \`not_a_service\`).
   Any registry-token holder sets \`kind\`, so this check catches mistakes. It is **not** an authorization boundary.

Its \`DELETE\` is compensation only: \`DELETE /v1/relay-policies/{id}?requestTag=<tag>\` removes the row it created
with that tag, if that row is still active and was created less than **15 minutes** ago. Anything else answers the
same 404 \`no_policy\`. Without the window, delete-and-create would let the central rewrite every policy it ever made.

Its \`GET /v1/relay-policies/{id}\` answers whether the id is taken, never the policy itself:

\`\`\`json
{"ok":true,"id":"svc-01","exists":true,"source":"d1","requestTag":"<tag>","keySha12":"<12 hex>"}
\`\`\`

\`source\` is \`d1\`, \`secret\` or \`null\` (with \`"exists":false\`). \`requestTag\` and \`keySha12\` appear only for a row the
central created. The central has no list.

**Operator.**
- \`PUT\` creates or overwrites, for any kind, and clears a tombstone.
- \`DELETE\` writes a **tombstone** (\`revokedAt\`) and wipes the stored key. It works for an id that exists only
  in the older secret too, so that entry stops relaying. Repeating it answers 200 with \`"revoked":false\`.
  An id with neither a D1 row nor a secret entry answers 404 \`no_policy\`.
- \`GET /v1/relay-policies\` and \`GET /v1/relay-policies/{id}\` show the full policy.

**A policy** in operator answers and in PUT answers is:

\`\`\`json
{"id":"svc-01","beaconPath":"/auth/relay-proof","source":"d1","keySha12":"<first 12 hex of sha256(key)>","requestTag":"<tag or null>","scope":"central","createdAt":"<ISO-8601>","revokedAt":null,"usable":true}
\`\`\`

- \`source\` is \`d1\` or \`secret\`. A secret-only id has \`keySha12\`, \`requestTag\`, \`scope\`,
  \`createdAt\` and \`revokedAt\` all \`null\`.
- \`scope\` is the scope of the token that last wrote the row.
- \`createdAt\` is when the current key or tombstone was written.
- \`usable\` says whether \`/go\` can use the entry now: a D1 row that opens with the current \`MZOK_POLICY_KEK\`
  and matches its stored hash, or a well-formed secret entry. A tombstone is \`false\`.
- No answer ever carries a key, its ciphertext or its full SHA-256.

**Storage.**
- Keys are stored as AES-GCM ciphertext under the Worker secret \`MZOK_POLICY_KEK\`: base64 of 32 random bytes,
  with the id as additional data and a fresh 12-byte IV per write. Next to it, the key's SHA-256.
- If \`MZOK_POLICY_KEK\` is missing or malformed, every policy route answers 503
  \`policy_store_unconfigured\`, and \`/go\` answers 503 \`relay_unconfigured\` for ids with a D1 row.
- A different valid \`MZOK_POLICY_KEK\` opens no existing row: \`/go\` answers 503 \`relay_unconfigured\` for each of
  them and operator answers show \`"usable":false\` until the operator writes them again.
- If \`MZOK_RELAY_POLICIES\` is set but is not a JSON object, MZOK cannot tell which ids it holds: every policy
  route answers 503 \`policy_secret_unreadable\`. \`/go\` then relays no secret-only id, as 0.4.2 did.
- Every write appends one row to \`relay_policy_log\`: id, action (\`create\`, \`replace\`, \`revoke\` or
  \`compensate\`), beacon path, the first 12 hex characters of the key's SHA-256, the token's scope, the
  request tag and the time. Idempotent repeats and refusals append nothing.
- The first authenticated policy request creates the tables \`relay_policies\` and \`relay_policy_log\` in one
  transaction if they are missing, and completes a half-created pair. Migration 0004 holds the same statements
  for local runs. \`/go\`, health, help and the registry routes never create them.

**What \`/go/{id}\` uses.**
- With a D1 row, only that row: an active row's key is decrypted and checked against the beacon; a tombstone
  answers 503 \`relay_unconfigured\`.
- Without a D1 row, the older Worker secret \`MZOK_RELAY_POLICIES\`, as in 0.4.2.
- If the D1 tables do not exist yet, or \`relay_policies\` has other columns, \`/go\` reads the device record as
  0.4.2 did.

**Operator notes.**
- Tombstoning an id that also lives in \`MZOK_RELAY_POLICIES\` must be paired with removing it from that secret.
  The tombstone blocks the secret entry only while the D1 row exists.
- A rollback to 0.4.2 after D1 writes needs the secret reconciled first, because 0.4.2 reads only the secret.
  Add every D1-only and rotated id with its key, taken from the key holders, and remove the tombstoned ids.

## Configure an authenticated relay (older secret, fallback until it is retired)

The Worker **secret** \`MZOK_RELAY_POLICIES\` is a JSON object keyed by device id. It is read only for ids that
have no D1 row:

\`\`\`json
{"example-device":{"key":"<independent random ASCII secret, 32-256 characters>","beaconPath":"/auth/relay-proof"}}
\`\`\`

Use a different random key per device; never reuse a token or the service's SSO client secret.
New policies go through \`/v1/relay-policies\`; this secret cannot be edited through any route. The registered device URL must be a
canonical HTTPS **origin**, without a path, credentials, query or fragment. Existing registry APIs
continue to allow HTTP and base paths; those entries cannot be used as authenticated relay targets.

For every GET/HEAD relay visit, MZOK requests:
\`GET <origin><beaconPath>?n=<32 lowercase hexadecimal random characters>\`.
No browser query, cookies or Authorization header are sent to that endpoint. MZOK does not follow
redirects, uses a 3-second timeout, and accepts only status 200, application/json, at most 1024 bytes:

\`\`\`json
{"mac":"<64 lowercase hexadecimal characters>"}
\`\`\`

The MAC is HMAC-SHA256, with UTF-8 key bytes, over UTF-8 \`nonce + "|" + canonical_origin\`.
For example the origin is \`https://device.example\`, without a trailing slash or default port.
The beacon signs its **configured current public HTTPS origin**, never an untrusted Host,
X-Forwarded-Host or origin query. Validate the nonce format, keep the key secret, and return no-store.
An old proof, a proof for another origin, or a redirect from the beacon cannot authorize forwarding.
If the tunnel rotates during a login, retry from the new service URL so its own browser cookie matches.

Ordinary service requests go directly to the service. This relay adds one Worker request, one D1 read
(device and policy in one statement) and one bounded proof request per entry/callback visit; do not use it
as a business API base URL.

## Errors

Every error is JSON: \`{"ok":false,"error":"<code>","message":"<human text, in Korean>"}\`.
Branch on \`error\`, never on \`message\`. Checks run in this order and the first failure answers:
plain http (403) → token (401, or 500 \`misconfigured\`) → route (404) → id (400) → method (405) → scope (403)
→ policy key store, then the older secret (503, policy routes) → body (400) → state (404/409). So without a valid token
protected routes answer 401, even one that does not exist. The public relay instead checks
HTTPS, method/id, device existence, trusted policy and destination proof, in that order.

| Status | error | Meaning |
|---|---|---|
| 400 | \`bad_id\` | the id breaks the id rule |
| 400 | \`bad_url\` | the body is not JSON, has no \`url\`, or the url breaks the url rule |
| 400 | \`bad_kind\` | \`kind\` is present and is not \`device\` or \`service\` |
| 400 | \`bad_body\` | a policy PUT body that is not a JSON object |
| 400 | \`bad_key\` | the policy key breaks the key rule |
| 400 | \`bad_beacon_path\` | the beacon path breaks the path rule |
| 400 | \`bad_request_tag\` | the request tag breaks the tag rule, or the central sent none |
| 401 | \`unauthorized\` | missing or unknown token |
| 403 | \`https_required\` | plain http — resend over https, and tell your user the token leaked |
| 403 | \`forbidden_scope\` | a known token on a route outside its scope |
| 404 | \`no_device\` | no such id |
| 404 | \`no_policy\` | no policy for that id (and, for the central's DELETE, no active row of its own with that tag) |
| 404 | \`not_found\` | no such route |
| 405 | \`method_not_allowed\` | the route exists, the method does not |
| 409 | \`policy_exists\` | central create-only: the id already has a D1 row, a tombstone or a secret entry |
| 409 | \`not_a_service\` | central create-only: the device record is not \`kind: "service"\` |
| 409 | \`policy_unusable\` | central retry: the row it created cannot be opened with the current key store |
| 502 | \`relay_unverified\` | target is not a canonical HTTPS origin or its fresh proof failed |
| 503 | \`relay_unconfigured\` | device has no usable relay policy: none, a tombstone, or a D1 row the key store cannot open |
| 503 | \`policy_store_unconfigured\` | \`MZOK_POLICY_KEK\` is missing or malformed |
| 503 | \`policy_secret_unreadable\` | \`MZOK_RELAY_POLICIES\` is set but is not a JSON object |
| 500 | \`misconfigured\` | two configured tokens are equal; relay policy routes and the central and operator scopes are closed |
| 500 | \`internal\` | server fault; details are only in the server log |

On a 500 or any answer that is not JSON, retry at most 3 times with backoff (1 s, 5 s, 30 s), then give up
and report. On Cloudflare error 1027 (daily limit), stop until 00:00 UTC.

## Examples

\`\`\`sh
B=${origin}
T=<token>
curl -sS -X PUT "$B/v1/devices/pi-01" -H "Authorization: Bearer $T" -d '{"url":"https://abc.trycloudflare.com"}'
curl -sS "$B/v1/devices"               -H "Authorization: Bearer $T"
curl -sS "$B/v1/devices/pi-01"         -H "Authorization: Bearer $T"
curl -sS -X DELETE "$B/v1/devices/pi-01" -H "Authorization: Bearer $T"
\`\`\`

A Content-Type header is optional; the PUT body must be JSON.

## Limits

- Cloudflare free plan: 100,000 requests per day for the whole account, reset at 00:00 UTC. Past that,
  Cloudflare answers error 1027 as an HTML page, not JSON. Do not poll in a tight loop.
- CORS is open to one origin only: the admin page at \`https://gbox3d.github.io\`, and never on
  \`/v1/relay-policies\`. A browser page on any other origin cannot call it; scripts, servers and devices are
  not affected by CORS.
`;
}
