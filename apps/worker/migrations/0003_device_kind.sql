-- 기기 목록은 실제 기기만 보여 준다. 서비스 주소의 개별 조회와 갱신은 그대로 유지한다.
-- 기존 행은 device 로 두며, 운영자가 서비스 행만 명시적으로 분류한다.
ALTER TABLE devices ADD COLUMN kind TEXT NOT NULL DEFAULT 'device' CHECK (kind IN ('device', 'service'));
