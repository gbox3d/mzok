# MZOK Portal Service 운영 및 재현

MZOK의 소스, 배포 위치, 설치와 복구 절차를 관리하는 문서다. 현재 호스트의 실제 주소와
실행 경로는 `system_info/services/mzok.md`에 기록한다. 이 문서의 기준일은 2026-12-09다.

## 구성과 소유 범위

| 구성 요소 | 실행 위치 | 소스 또는 설정 | 역할 |
|---|---|---|---|
| MZOK API | Cloudflare Workers, Worker 이름 `mzok` | `apps/worker/src/`, `apps/worker/wrangler.jsonc` | 기기 ID와 터널 URL 저장·조회·삭제 |
| MZOK DB | Cloudflare D1, DB 이름 `mzok`, 바인딩 `DB` | `apps/worker/migrations/` | 기기 주소와 갱신 시각 저장 |
| MZOK 관리 화면 | GitHub Pages | `docs/index.html` | 서버 주소·토큰 입력, 목록 조회, 터널 주소 열기 |
| 자동 터널 연동 클라이언트 | 각 장비의 PM2 `baro-tunnel-auto` | 별도 저장소 `baro_tunnel/scripts/keep.sh` | cloudflared 유지, 주소가 바뀌면 MZOK에 등록 |

```mermaid
flowchart LR
    Keeper["각 장비: baro-tunnel-auto"] -->|"기기 ID와 URL 등록"| API["MZOK Portal Service: Cloudflare Worker"]
    Page["관리 화면: GitHub Pages"] -->|"주소 조회"| API
    API --> DB["Cloudflare D1"]
    Browser["서비스 사용자"] -->|"조회한 URL로 접속"| Tunnel["Cloudflare 터널"]
    Tunnel --> Origin["장비의 원본 웹 서비스"]
```

`baro-tunnel-auto`의 재시작은 해당 장비의 터널 주소를 바꾼다. MZOK API 배포는
`mzok/apps/worker`에서 Wrangler로 수행한다. MZOK를 관리할 때는 이 저장소를 작업 위치로 삼는다.

## 소스와 재현 기준 버전

원본 저장소는 <https://github.com/gbox3d/mzok>다. 다음은 로컬 재현을 확인한 조합이다.
소스 확인 커밋은 실제 Cloudflare 배포 이력과 구분해서 기록한다.

| 항목 | 확인한 값 |
|---|---|
| MZOK 소스 커밋 | `dbc219b5b8708c8d4a49b34562bba6fdcd45dd06` |
| Node.js | `24.15.0` |
| pnpm | `11.1.0`, 루트 `package.json`의 `packageManager` |
| Wrangler | `4.136.3`, `apps/worker/package.json` |
| Miniflare | `5.20260921.0-alpha`, `apps/worker/package.json` |
| Worker API 버전 | `0.3.0`, `apps/worker/src/index.js` |

새 호스트에서 소스를 확보한다. Node.js 24.15.0과 pnpm 11.1.0을 준비한 뒤 실행한다.

```bash
mkdir -p ~/works
git clone https://github.com/gbox3d/mzok.git ~/works/mzok
cd ~/works/mzok
git checkout --detach dbc219b5b8708c8d4a49b34562bba6fdcd45dd06
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm test
```

재현 기준 커밋을 고정할 때 `git checkout`을 쓴다. 이후 개발을 시작할 때는 별도 브랜치를 만든다.
`pnpm-workspace.yaml`에 선언된 esbuild·workerd 빌드 허용 설정도 소스와 함께 보관한다.

2026-12-09 새 체크아웃에서 의존성 35개 설치와 테스트 11개 통과를 확인했다.
테스트는 로컬 Miniflare와 D1을 사용하며 Cloudflare 계정이나 운영 토큰이 필요하지 않다.

## 로컬 개발 실행

새 작업 폴더에서 다음을 실행한다. 기존 `.dev.vars`가 있으면 덮어쓰지 않고 값을 확인한다.

```bash
cd ~/works/mzok/apps/worker
if [ ! -f .dev.vars ]; then
  install -m 600 .dev.vars.example .dev.vars
fi
pnpm exec wrangler d1 migrations apply mzok --local
pnpm exec wrangler dev --ip 127.0.0.1
```

로컬 주소는 `http://127.0.0.1:8787`이다. 별도 터미널에서 상태를 확인한다.

```bash
curl --fail http://127.0.0.1:8787/v1/health
curl --fail http://127.0.0.1:8787/api/help
```

## 기존 Cloudflare 배포 갱신

Worker와 D1을 소유한 Cloudflare 계정의 접근 권한을 먼저 확인한다. 저장소에 있는
`database_id`는 기존 DB의 식별자다. 다른 계정에서는 해당 계정의 DB 식별자를 사용한다.

```bash
cd ~/works/mzok/apps/worker
pnpm exec wrangler login
pnpm exec wrangler whoami
pnpm exec wrangler d1 list
pnpm exec wrangler deployments list
```

코드만 갱신할 때는 다음 명령으로 배포한다. 프로젝트에 고정된 Wrangler를 사용한다.

```bash
pnpm exec wrangler deploy
```

스키마 변경이 있으면 아래 백업을 먼저 수행하고, `wrangler d1 migrations list mzok --remote`로
미적용 항목을 확인한 뒤 `wrangler d1 migrations apply mzok --remote`를 실행한다.
`0002`는 예전 토큰 테이블과 일부 열을 제거하므로 마이그레이션 내용을 확인한다.

운영 토큰은 `pnpm exec wrangler secret put MZOK_TOKEN`으로 등록한다. 기존 값을 유지할 때는
보관된 동일 토큰을 입력한다. 값을 바꾸면 모든 연동 클라이언트와 관리 화면도 같은 값으로 갱신한다.

## 새 Cloudflare 계정 또는 빈 DB에서 구축

계정 이메일 인증과 로그인 후, 빈 DB를 만들고 마이그레이션을 적용한다.

```bash
cd ~/works/mzok/apps/worker
pnpm exec wrangler login
pnpm exec wrangler d1 create mzok --binding DB --update-config
pnpm exec wrangler d1 migrations apply mzok --remote
pnpm exec wrangler deploy
pnpm exec wrangler secret put MZOK_TOKEN
```

첫 배포는 대화형 터미널에서 실행하고 workers.dev 서브도메인을 확인한다. 발급된 API 주소를
각 클라이언트 설정과 관리 화면에 입력한다. 새 계정에서 만들어진 `wrangler.jsonc`의 DB 식별자도 보관한다.

## 관리 화면 배포

원본 저장소의 GitHub Pages 설정은 `main` 브랜치의 `/docs` 폴더다. 관리 주소는
<https://gbox3d.github.io/mzok/>다. 화면에서 Worker API 주소와 토큰을 입력한다.

다른 GitHub 계정이나 도메인으로 옮기면 `apps/worker/src/index.js`의 `PAGE_ORIGIN`을
새 출처에 맞춘다. 화면을 수정할 때는 `docs/index.html`의 `PAGE_VERSION`도 갱신한다.
Pages 배포 권한과 Worker 배포 권한은 각각 준비한다.

## 설정 보관과 D1 백업

접속 정보의 로컬 보관 예제를 만든다. 실제 값은 Git 밖에 둔다.

```bash
cd ~/works/mzok
install -d -m 700 __localfiles
if [ ! -f __localfiles/.env ]; then
  (
    umask 077
    cat > __localfiles/.env <<'EOF'
MZOK_URL=https://replace-with-your-worker.workers.dev
MZOK_TOKEN=
EOF
  )
fi
```

`__localfiles/.env`에 실제 `MZOK_URL`, `MZOK_TOKEN`을 입력한다. 이 파일은 복구용 접속 정보다.
Wrangler 배포본의 비밀값은 위의 `secret put` 명령으로 별도 등록한다.
같은 내용의 예제는 `deploy/mzok.env.example`에도 있다. 위 명령은 이 예제가 없는 기준 커밋에서도 실행된다.

| 보관 대상 | 복구에 필요한 내용 |
|---|---|
| 소스와 `pnpm-lock.yaml` | 코드·도구 버전, 마이그레이션 |
| `apps/worker/wrangler.jsonc` | Worker 이름, DB 바인딩과 실제 `database_id` |
| 암호화된 별도 비밀 보관소 | Cloudflare·GitHub 계정 접근 수단, `MZOK_TOKEN`, API 주소 |
| D1 SQL 백업 | 기기 주소 데이터와 스키마 |
| 각 클라이언트의 비공개 설정 | 기기 ID, 원본 포트, MZOK 주소와 토큰 |

D1 백업은 Cloudflare 계정에 로그인한 터미널에서 수행한다.

```bash
cd ~/works/mzok/apps/worker
install -d -m 700 ../../__localfiles
MZOK_BACKUP_FILE="../../__localfiles/mzok-$(date +%Y%m%d-%H%M%S).sql"
(umask 077; pnpm exec wrangler d1 export mzok --remote --output "$MZOK_BACKUP_FILE")
```

백업은 다른 저장 장치의 비밀 보관소에도 복사한다. 복원 전에 `wrangler.jsonc`의 `database_id`가
복원 대상으로 만든 새 빈 DB를 가리키는지 확인한다. 새 빈 DB로 데이터를 복원할 때는
`wrangler d1 execute mzok --remote --file <백업.sql>`을 사용한다. 가져온 스키마와
마이그레이션 이력을 확인한 뒤 추가 마이그레이션 여부를 판단한다.
SQL 가져오기와 빈 DB 마이그레이션은 같은 DB에 무조건 이어 실행하지 않는다.

기기 등록은 클라이언트가 다시 만들 수 있다. `baro_tunnel`의 PID 파일·로그·과거 퀵터널 URL은
새 호스트 복구에 사용하지 않는다. 클라이언트 설정을 복원하고 새 터널 주소를 등록한다.

## 상태 확인과 장애 구분

| 확인 항목 | 명령 또는 위치 | 정상 기준 |
|---|---|---|
| MZOK API | `GET <MZOK_URL>/v1/health` | HTTP 200, `name=mzok` |
| API 설명 | `GET <MZOK_URL>/api/help` | HTTP 200, Markdown |
| 기기 등록 | Bearer 인증으로 `GET <MZOK_URL>/v1/devices/<id>` | HTTP 200, 반환된 URL이 현재 터널 URL과 일치 |
| Worker 이력·로그 | `pnpm exec wrangler deployments list`, `pnpm exec wrangler tail` | 해당 계정과 배포본 확인 |
| 자동 터널 클라이언트 | `baro_tunnel`에서 `./tunnel.sh status`, `./tunnel.sh check <포트>` | 프로세스·원본·공개 연결·등록 주소 확인 |

401은 토큰을 확인한다. 404는 해당 기기 ID의 등록 여부를 확인한다. 5xx는 Worker 로그와
D1 바인딩을 확인한다. MZOK 조회가 성공해도 대상 서비스의 상태는 별도로 점검한다.

`baro-tunnel-auto`를 새 호스트에 설치하는 절차는
[Baro Tunnel README의 자동 터널 절](https://github.com/gbox3d/baro_tunnel#자동-터널과-포털-mzok--mzokenv-가-스위치다)에 있다.
`autostart`는 실행 중인 클라이언트도 재시작하므로 평상시 점검에는 `status`와 `check`를 사용한다.

## 검증 범위와 갱신 기준

로컬 재현 검증은 새 체크아웃, 잠금 파일 설치, Miniflare·D1 테스트 11개다.
운영 점검에서는 API 상태와 기존 기기 등록의 읽기 요청을 확인했다. Cloudflare 배포 커밋은
계정의 `deployments list` 결과로 확인하며, 로컬 체크아웃 커밋과 같다고 추정하지 않는다.

소스 커밋·Node·pnpm·Wrangler 버전, 배포 계정·DB, 관리 화면 출처가 바뀌면 이 문서를 갱신한다.
도구를 갱신할 때는 로컬 테스트를 먼저 실행하고, 배포 후 API와 기존 클라이언트 조회를 확인한다.

참고 문서: [Cloudflare D1 SQL 백업·복원](https://developers.cloudflare.com/d1/best-practices/import-export-data/),
[Wrangler 명령 실행](https://developers.cloudflare.com/workers/wrangler/commands/).
