# Supabase 설정 가이드

이 앱은 Supabase 를 다음 용도로 사용합니다.

| 영역 | 용도 |
|---|---|
| Auth | Slack OIDC 로그인 (PKCE / implicit 둘 다 처리) |
| Postgres | `profiles`, `messages`, `usage_aggregates`, `mcp_aggregates`, `plugin_aggregates` |
| Realtime | 팀 채팅 (#general 채널) `messages` 테이블 INSERT/DELETE 구독 |
| RPC | `get_top_users`, `get_top_mcp`, `get_top_plugins`, `get_weekly_top10` 등 (사내 집계) |

## 1. 프로젝트 생성 (이미 됐다면 스킵)

1. https://supabase.com/dashboard → **New project**
2. 리전: 가까운 곳 (도쿄/서울)
3. Postgres password: 안전한 곳에 보관 (DB 직접 접속 시 필요. 평소엔 publishable key 만 사용)

## 2. Slack OIDC provider 활성화

> Slack App 자체 설정은 `docs/SLACK_APP_SETUP.md`. 여기는 그 결과를 Supabase 에 붙이는 단계.

1. Dashboard → **Authentication → Providers** → **Slack (OIDC)** 토글 ON
2. **Client ID**, **Client Secret** 입력 (Slack App Basic Information 에서 복사)
3. 화면 상단의 **Callback URL** 표시 — 보통 `https://<project-ref>.supabase.co/auth/v1/callback`
   이 URL 을 **Slack App 의 Redirect URL** 에 등록해야 함 (`docs/SLACK_APP_SETUP.md` 참고)
4. **Save**

## 3. Redirect URL 화이트리스트 (중요)

**Authentication → URL Configuration**:

### Site URL
앱이 OAuth 후 사용자를 보낼 기본 URL. 우리 흐름은 **GitHub Pages 의 success page** 를 거쳐 deep link 호출:
```
https://madup-dct.github.io/madup-token-monitor/auth-callback/
```

### Additional Redirect URLs
다음 두 개 등록 (정확히 일치해야 함):
```
https://madup-dct.github.io/madup-token-monitor/auth-callback/
madup-token-monitor://auth/callback
```

> 두 번째의 custom URI scheme 은 success page 가 forward 한 deep link 가 supabase 의 auth state 와
> 연결되도록 명시. 만약 success page 를 거치지 않고 deep link 로 직접 redirect 가 필요하면 첫 번째 없이도
> 동작은 하지만, 브라우저 탭이 무한 로딩으로 멈추는 UX 가 발생. 첫 번째를 사용하는 것이 권장.

## 4. 데이터베이스 마이그레이션 적용

`supabase/migrations/*.sql` 의 모든 파일을 순서대로 적용.

### 옵션 A — Supabase CLI

```bash
supabase link --project-ref <project-ref>
supabase db push
```

### 옵션 B — SQL Editor 수동

`supabase/migrations/` 의 파일들을 번호 순서대로 Supabase Dashboard → **SQL Editor → New query** 에
붙여넣고 실행.

> 중요한 마이그레이션:
> - `0001_init.sql` 등 `profiles` / `messages` / `usage_aggregates` / `mcp_aggregates` / `plugin_aggregates` 정의 + RLS
> - `0005_top_users.sql` (또는 그에 해당하는 RPC) — 리더보드. 누락 시 Leaderboard 페이지에서 명시적 에러 메시지 표시.

## 5. RLS (Row Level Security)

이 앱은 RLS 가 활성화된 상태에서 **publishable / anon key** 로 호출. 따라서 마이그레이션의
RLS 정책 (`auth.uid() = id`, `share_consent = true` 인 행만 SELECT 등) 이 그대로 적용되어야 함.

마이그레이션 SQL 안에 모두 정의되어 있으니 추가 작업 없음. (Supabase Dashboard → Authentication →
Policies 에서 검증 가능.)

## 6. Storage 버킷 (선택)

채팅에서 이미지 첨부를 사용하면 `messages` 의 `image_url` 컬럼에 storage URL 을 넣음. 별도 버킷이
필요하면 Dashboard → **Storage → New bucket** 으로 생성 + public 또는 RLS 로 보호.

## 7. API 키 가져오기 (`.env` 와 GitHub Secret 에 들어갈 값)

Dashboard → **Project Settings → API Keys** (또는 `/settings/api-keys`):

| 항목 | 들어갈 자리 | 비고 |
|---|---|---|
| **Project URL** (`https://<project-ref>.supabase.co`) | `VITE_SUPABASE_URL` | 짧은 문자열 |
| **anon public** 또는 **Publishable key** (`sb_publishable_*`) | `VITE_SUPABASE_PUBLISHABLE_KEY` | 클라이언트가 쓰는 키 |
| **service_role** / **Secret key** (`sb_secret_*`) | **절대 사용 금지** (클라이언트 노출 = RLS 우회) | 서버 only |

> 앱 코드의 import 명은 `VITE_SUPABASE_PUBLISHABLE_KEY` 로 통일. Supabase 의 새 key 시스템은
> `sb_publishable_*` 로 prefix. 기존 anon JWT 키 (`eyJ*`) 도 동작하지만 deprecated 권장 안 됨.

## 8. 자주 만나는 함정

- **"Invalid API key" 무한 로딩** = 클라이언트가 등록한 key 가 위 publishable / anon 이 아닌 경우.
  service_role 을 잘못 넣었거나, 다른 프로젝트의 key 를 넣었을 때 발생.
- **OAuth 후 `redirect_uri_mismatch`** = Site URL 또는 Additional Redirect URLs 화이트리스트 누락.
  특히 trailing slash 까지 정확히 일치해야 함.
- **`get_top_users` not found** = 마이그레이션 미적용. SQL Editor 또는 `supabase db push` 다시.
- **CORS 차단** = Supabase 는 일반적으로 CORS 통과. 만약 차단되면 Project URL 이 잘못 들어갔을 가능성.

## 9. 다음 단계

값 확정 후 다음 두 곳에 동일하게 등록:

1. **로컬**: 프로젝트 root 의 `.env` (gitignored)
2. **GitHub Repository Secrets**: `docs/GITHUB_SECRETS.md` 참고

## 10. 문의하기 Edge Function (`inquiry`)

앱의 [문의하기]가 부르는 함수. 사용자 토큰을 확인하고 글·화면·버전을 `inquiry_log` 에, 이미지를 비공개 버킷
`inquiry-images` 에 저장한다. 슬랙에는 올리지 않는다. 쌓인 문의는 서아가 11절 `inquiry-feed` 로 읽어 정리한다.

| 구성 | 위치 |
|---|---|
| 함수 코드 | `supabase/functions/inquiry/index.ts`(진입점), `lib.ts`(검증·저장·횟수 로직), `lib.test.ts`(vitest) |
| 공용 | `supabase/functions/_shared/inquiry_images.ts`(버킷 경로 규칙), `service_key.ts`(서버 키 고르기) |
| DB | `supabase/migrations/0028_inquiry_log.sql` — `inquiry_log`(본문·화면·버전·이미지 경로·상태, 이름·이메일 없음) + 버킷 `inquiry-images`(비공개, 정책 없음) + RPC `take_inquiry_slot` / `finish_inquiry` / `release_inquiry_slot` + 보존 `inquiry_purge_candidates` / `purge_inquiry_rows`(service_role 전용) |
| 함수 설정 | `supabase/config.toml` 의 `[functions.inquiry] verify_jwt = false` — 토큰은 함수 안에서 `auth.getUser` 로 검증한다 |

### 요청·응답 계약 (앱 `src/lib/inquiry.ts` 와 같음)

- 요청: `POST /functions/v1/inquiry`, `Authorization: Bearer <사용자 토큰>`, 본문 `{requestId(uuid), message(1~2000자), screen, appVersion, images[≤3, JPEG/PNG data URL, 장당 2MiB]}`
- 성공 200: `{accepted: true, inquiryId: "TM-<id>", attachmentsAttached, attachmentsFailed, duplicate}`
- 오류: 400 `INQUIRY_INVALID`(field·index) · 401 `UNAUTHORIZED` · 409 `INQUIRY_IN_PROGRESS` · 429 `INQUIRY_RATE_LIMITED`(retryAfter) · 500 `INQUIRY_INTERNAL`(본문 저장 실패) · 503 `INQUIRY_NOT_CONFIGURED`(서버 키 없음)
- 처리 순서: `take_inquiry_slot` → 이미지 업로드(`<id>/<n>.<jpg|png>`, service 키) → `finish_inquiry`(사용자 토큰, DB 가 값·경로를 다시 검사) → status `new`.
  이미지 한 장 실패는 `attachmentsFailed` 로만 알린다. 본문 저장이 실패하면 500 + 칸 반환, 칸을 실제로 지웠을 때만 이미지도 지운다.

### 배포 순서 (정하늘, PLAN D1 승인 후)

1. 미적용 확인: SQL Editor 에서
   `select to_regclass('public.inquiry_log'), exists(select 1 from supabase_migrations.schema_migrations where version = '0028');`
   둘 다 null/false 일 때만 이 0028 을 적용한다. 하나라도 있으면 변경분을 0029 로 옮긴다.
2. 마이그레이션: `supabase db push` 또는 SQL Editor 에서 `0028_inquiry_log.sql` 실행.
3. 함수 배포: `supabase functions deploy inquiry` (config.toml 의 verify_jwt=false 가 같이 적용된다. 대시보드에서 배포하면 "Verify JWT" 를 끈다).
   따로 넣을 시크릿은 없다. `SUPABASE_URL`·`SUPABASE_ANON_KEY`·`SUPABASE_SECRET_KEYS`(또는 구형 `SUPABASE_SERVICE_ROLE_KEY`)는 Supabase 가 자동으로 넣는다.
4. 확인: 앱(또는 curl)으로 1건 보내 `TM-<id>` 가 오고, 11절 피드 `list` 에 보이는지 본다.
5. 앱 릴리즈. 함수는 앱과 따로 배포·롤백된다.

롤백: 함수만 내리려면 `supabase functions delete inquiry`(앱은 503/404 를 "보내지 못함"으로 안내). 테이블·RPC 는 남겨도 앱 다른 기능에 영향 없다.

### 로컬 검증

```bash
supabase start                 # 마이그레이션 0001~0028 적용 + 함수 서빙(Docker 필요)
supabase functions serve inquiry inquiry-feed --env-file supabase/functions/.env   # 피드 키 해시(11절). .env 는 gitignore 대상
./node_modules/.bin/vitest run supabase   # lib.test.ts 들
```

- 기본 API 포트(54321)가 다른 프로그램과 겹치면 `config.toml` 의 `[api] port` 를 임시로 바꿔 띄운다(커밋하지 않는다).
- 이 Mac 에서는 `127.0.0.1:54321` 이 빈 응답을 낼 수 있어 `localhost:54321` 로 부른다. 테스트 사용자는 `@madup.com` 이메일만 가입된다(가입 트리거).

### 운영 메모

- 횟수: 사용자별 10분 5건(429 + `retryAfter`). 같은 `requestId` 재요청은 다시 저장하지 않고 처음 결과를 돌려준다.
- 함수 로그에는 `inquiry_saved`(사용자 ID·접수번호·화면·글 길이·이미지 수), `inquiry_image_failed`(접수번호·몇 번째), `inquiry_store_failed` 만 남는다. 토큰·본문·이미지는 남기지 않는다.
- `inquiry_log` 와 버킷 `inquiry-images` 는 앱에서 직접 읽거나 쓸 수 없다(테이블 권한 회수, storage 정책 없음). 운영 확인은 SQL Editor(postgres) 또는 11절 피드로.
- 이미지 파일은 SQL 로 지울 수 없다(`storage.protect_delete` 트리거). 지울 때는 Storage API(피드 `purge`)를 쓴다.

## 11. 문의 피드 Edge Function (`inquiry-feed`)

서아(읽기)·지희(쓰기)가 `~/dev/agent-autoupdate/scripts/inquiry_feed.py` 로 부르는 함수. 사용자 JWT 를 받지 않고
헤더 `x-feed-key` 의 범위 키로만 들어온다. 함수 안에서 service 키를 쓰지만 키는 함수 밖으로 나가지 않는다.

| 키 | 시크릿(서버에는 SHA-256 hex 만) | 할 수 있는 것 |
|---|---|---|
| 읽기(서아) | `INQUIRY_FEED_READ_KEY_SHA256` | `head` · `list` · `image` |
| 쓰기(지희) | `INQUIRY_FEED_WRITE_KEY_SHA256` | 읽기 + `set_status` · `purge` |

요청은 모두 `POST /functions/v1/inquiry-feed`, 본문 JSON `{action, ...}`(4KB 이하).

| action | 입력 | 응답 |
|---|---|---|
| head | — | `{latest_id}` — pending 을 뺀 가장 큰 id(없으면 null) |
| list | `status`(new/triaged/assigned/done/held, 기본 new), `after_id`(기본 0), `limit`(기본 20, 최대 50) | `{items:[{inquiry_id, id, created_at, status, screen, app_version, message, image_count, images_failed}], next_after_id}` — 이름·이메일·user_id 없음 |
| image | `id`, `n`(1~3) | `{path: "/storage/v1/object/sign/...?token=…", ext, expires_in: 60}` — 호스트는 부르는 쪽이 피드 주소로 붙인다 |
| set_status | `id`, `from`, `to` | 허용 전이: new→triaged/held, triaged→assigned/held/done, assigned→done/held, held→triaged. 현재 상태가 from 과 다르면 409 `FEED_STATUS_CONFLICT`(current) |
| purge | — | 컷오프(0027, 이번 달+직전 2개월) 이전 done/held 와 1일 넘은 pending 을 한 번에 50행까지. 이미지(Storage API) → 행 순서. `{purged, more}` |

오류: 400 `FEED_INVALID` · 401 `FEED_UNAUTHORIZED` · 403 `FEED_FORBIDDEN`(읽기 키로 쓰기) · 404 `FEED_NOT_FOUND` · 409 `FEED_TRANSITION_NOT_ALLOWED`/`FEED_STATUS_CONFLICT` · 503 `FEED_NOT_CONFIGURED` · 500 `FEED_INTERNAL`.

### 활성화 (정하늘, PLAN D1 승인 후)

1. 키 2개를 만든다(32바이트 무작위). 원문은 키체인에만 넣고, 서버에는 해시만 넣는다.
   ```bash
   security add-generic-password -a madup-token-monitor -s madup-inquiry-feed-read  -w "$(openssl rand -hex 32)"
   security add-generic-password -a madup-token-monitor -s madup-inquiry-feed-write -w "$(openssl rand -hex 32)"
   supabase secrets set \
     INQUIRY_FEED_READ_KEY_SHA256=$(security find-generic-password -a madup-token-monitor -s madup-inquiry-feed-read -w | tr -d '\n' | shasum -a 256 | cut -d' ' -f1) \
     INQUIRY_FEED_WRITE_KEY_SHA256=$(security find-generic-password -a madup-token-monitor -s madup-inquiry-feed-write -w | tr -d '\n' | shasum -a 256 | cut -d' ' -f1)
   ```
2. `supabase functions deploy inquiry-feed`.
3. 확인: `INQUIRY_FEED_URL=https://<ref>.supabase.co/functions/v1/inquiry-feed inquiry_feed.py head` → `inquiry latest=…`.
4. 서아 cron·purge cron 등록은 PLAN 조정 8·10(agent-autoupdate 쪽 안내).

키 교체: 위 1단계를 다시 하고 `supabase secrets set` 만 하면 된다(앱·inquiry 함수 영향 없음).

