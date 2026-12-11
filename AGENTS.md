# MZOK 에이전트 지침

## 작업 위치

- 주소 등록·조회 API는 `apps/worker/src/`, D1 스키마는 `apps/worker/migrations/`에서 수정한다. 기기 목록에는 `kind=device`만 표시하고, 개별 ID 조회는 기기와 서비스 모두 지원한다. 등록 주소로의 연결은 클라이언트가 담당한다.
- API 사용법을 바꾸면 [README](readme.md)와 Worker의 `GET /api/help`도 갱신한다.
- DGX의 실제 서비스 주소와 실행 경로는 인접한 `system_info/services/mzok.md`에서 확인한다. 터널을 유지하고 MZOK에 등록하는 PM2 프로세스 `baro-tunnel-auto`는 별도 저장소 `baro_tunnel`에서 관리한다.

## 로컬 설치와 검증

새 호스트에서는 `git clone https://github.com/gbox3d/mzok.git`으로 소스를 받는다. 과거 장애를 재현할 때는 해당 커밋을 별도 체크아웃에서 사용한다. Node.js 24.15.0에서 확인했으며 pnpm 버전은 루트 `package.json`의 `packageManager`를 따른다. Wrangler와 Miniflare는 `apps/worker/package.json`과 잠금 파일에 고정된 버전을 사용한다.

저장소 루트에서 실행한다. 테스트는 로컬 Miniflare와 D1을 사용한다.

```sh
pnpm install --frozen-lockfile
pnpm test
```

새 로컬 DB로 API를 실행하려면 다음 명령을 사용한다. 기존 `.dev.vars`는 유지한다. `wrangler.jsonc`의 `database_id`를 바꾸면 Wrangler가 별도 로컬 DB를 사용하므로 새 DB에 마이그레이션을 적용한다.

```sh
cd apps/worker
test -f .dev.vars || install -m 600 .dev.vars.example .dev.vars
pnpm exec wrangler d1 migrations apply mzok --local
pnpm exec wrangler dev --ip 127.0.0.1
```

다른 터미널에서 `http://127.0.0.1:8787/v1/health`와 `http://127.0.0.1:8787/api/help`의 응답을 확인한다.

## 공개 페이지

관리 화면은 `webui/index.html`, 설명 페이지는 `webui/how-it-works.html`에서 편집한다. 관리 화면을 수정할 때는 `PAGE_VERSION`도 갱신한다. `main` 반영 후 두 공개 URL에서 배포 결과를 확인한다. 공개 도메인을 옮기면 Worker의 `PAGE_ORIGIN`을 새 출처에 맞추고 CORS 테스트를 실행한다. [관리 화면](https://gbox3d.github.io/mzok/) · [설명 페이지](https://gbox3d.github.io/mzok/how-it-works.html)

GitHub의 **Settings → Pages → Source**에서 **GitHub Actions**를 선택한다. [Pages 워크플로](.github/workflows/pages.yml)는 `main`에서 `webui/`가 바뀌면 폴더 내용을 사이트 루트에 게시한다. 수동 배포는 **Actions → Deploy webui to Pages → Run workflow**에서 `main`을 선택한다.

## Cloudflare 배포

Wrangler 명령은 `apps/worker`에서 `pnpm exec wrangler`로 실행한다. 운영 작업 전에 `whoami`, `d1 list`로 계정과 대상 DB를 확인하고 `wrangler.jsonc`의 Worker 이름 `mzok`, 바인딩 `DB`, `database_id`를 대조한다. 로그인이 필요하면 `pnpm exec wrangler login`을 실행한다.

- 기존 Worker의 코드만 배포할 때는 `pnpm test` 후 `pnpm exec wrangler deploy`를 실행한다. 배포본은 `pnpm exec wrangler deployments list`와 운영 `/v1/health`의 버전으로 확인한다.
- 기존 DB의 스키마를 변경할 때는 먼저 SQL 백업을 만든다. `pnpm exec wrangler d1 migrations list mzok --remote`로 이력을 확인하고 각 SQL을 실제 스키마와 대조한다. `0002_simplify.sql`은 예전 토큰 테이블과 두 열을 제거한다. `0002`까지 적용한 DB에서는 첫 인증된 주소록 요청이 `devices.kind` 열을 추가할 수 있다. `PRAGMA table_info(devices)`에서 이미 `kind`가 보이면 `0003_device_kind.sql`의 `ADD COLUMN`을 다시 실행하지 않는다.
- 새 계정에는 이메일 인증 후 `pnpm exec wrangler d1 create mzok --binding DB --update-config`로 DB를 만든다. 빈 DB에서 `pnpm exec wrangler d1 migrations apply mzok --remote`로 전체 마이그레이션을 적용한다. 첫 Worker 배포는 대화형 터미널에서 실행해 workers.dev 서브도메인을 확인한다.
- 운영 토큰은 `pnpm exec wrangler secret put MZOK_TOKEN`으로 등록한다. 토큰을 교체하면 연동 클라이언트와 관리 화면에도 새 값을 설정한다.

## 백업과 복원

실제 API 주소·토큰은 Git에서 제외한 `__localfiles/.env`에 둔다. 처음에는 저장소 루트에서 `install -d -m 700 __localfiles`를 실행하고, 파일이 없을 때만 `install -m 600 deploy/mzok.env.example __localfiles/.env`로 만든다. Cloudflare 및 GitHub 계정 복구 수단, API 주소·토큰, 클라이언트별 기기 ID·원본 포트는 별도 비밀 보관소에도 보관한다.

D1 백업은 다음과 같이 만들고, SQL 파일을 별도 보관소에 복사한다.

```sh
cd apps/worker
install -d -m 700 ../../__localfiles
(
  umask 077
  backup="../../__localfiles/mzok-$(date +%Y%m%d-%H%M%S).sql"
  pnpm exec wrangler d1 export mzok --remote --output "$backup"
)
```

복원할 때는 `wrangler.jsonc`의 `database_id`가 복원 대상으로 만든 빈 DB인지 확인하고 `pnpm exec wrangler d1 execute mzok --remote --file <백업.sql>`로 가져온다. 복원된 스키마·마이그레이션 이력을 확인한 뒤 필요한 변경만 적용한다. 클라이언트는 기기 ID와 원본 포트를 복구한 뒤 새 터널 주소를 등록한다. [D1 가져오기와 내보내기](https://developers.cloudflare.com/d1/best-practices/import-export-data/)

## 배포 확인과 장애 점검

- `GET /v1/health`에서 HTTP 200과 `name=mzok`, `GET /api/help`에서 Markdown 응답을 확인한다. Bearer 토큰으로 `GET /v1/devices/<id>`를 호출해 등록값이 기기의 현재 터널 주소와 일치하는지 확인한다.
- 인증 오류(401)는 토큰을, 개별 기기 조회의 404는 해당 ID의 등록 여부를 확인한다. 서버 오류(5xx)는 `pnpm exec wrangler tail`의 로그와 D1 바인딩을 확인한다.
- 주소 조회에 성공한 뒤 대상 서비스 연결이 실패하면 해당 장비의 `baro_tunnel`에서 `./tunnel.sh status`와 `./tunnel.sh check <포트>`로 원본 서비스·터널·등록 상태를 확인한다. `autostart`는 실행 중인 클라이언트를 재시작하고 터널 주소가 바뀔 수 있으므로 점검에는 조회 명령을 사용한다. [Baro Tunnel 설치 및 연동](https://github.com/gbox3d/baro_tunnel)
