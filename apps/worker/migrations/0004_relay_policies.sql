-- 0.5.0: 중계 정책을 D1 에 둔다. 로컬 실행(테스트·wrangler dev)용이다.
-- 운영 D1 은 이 호스트에서 마이그레이션할 수 없다: Worker 가 인증된 첫 정책 요청에서 같은 문장
-- (src/index.js POLICY_TABLES)을 한 batch 로 실행해 표를 만든다. 그래서 이 파일도 IF NOT EXISTS 로 멱등이다.
--   key_ct, key_iv : MZOK_POLICY_KEK 아래 AES-GCM 암호문과 IV (base64, AAD = id). 평문 키는 어디에도 없다.
--   key_sha256     : 평문 키의 SHA-256 (create-only 와 같은 요청의 반복 판정용). 어느 답에도 전체가 나가지 않는다.
--   scope          : 행을 마지막으로 쓴 토큰의 범위 (central | operator). 본문이 아니라 토큰에서 온다.
--   revoked_at     : 운영자의 폐기 표시 (ms). 표시가 있으면 /go 는 옛 secret 으로 돌아가지 않는다.
-- relay_policy_log 는 쓰기마다 한 줄 붙는 기록이다. 키는 앞 12자 해시만 남긴다.
CREATE TABLE IF NOT EXISTS relay_policies (
  id          TEXT PRIMARY KEY,
  key_ct      TEXT NOT NULL,
  key_iv      TEXT NOT NULL,
  key_sha256  TEXT NOT NULL,
  beacon_path TEXT NOT NULL,
  request_tag TEXT,
  scope       TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  revoked_at  INTEGER
);

CREATE TABLE IF NOT EXISTS relay_policy_log (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  id          TEXT NOT NULL,
  action      TEXT NOT NULL,
  beacon_path TEXT,
  key_sha12   TEXT,
  scope       TEXT NOT NULL,
  request_tag TEXT,
  at          INTEGER NOT NULL
);
