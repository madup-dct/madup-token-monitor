# Slack App 설정 가이드

이 문서는 두 가지 시나리오를 다룹니다:

- **Path A — 개발/테스트용**: 내가 직접 신규 Slack App을 만들어 빠르게 동작 확인
- **Path B — 운영 전환용**: 기존 사내 Slack App으로 교체 (Client ID/Secret만 갈아끼움)

> 두 path는 **앱 코드 수정 없이 환경설정만 바꾸면 전환 가능**합니다. Supabase Auth Slack Provider의 Client ID/Secret만 교체하면 끝.

---

## Path A — 개발/테스트용 (5분 안에 끝)

### 1. App 생성

1. https://api.slack.com/apps → **Create New App** → **From scratch**
2. App 이름: `madup-token-monitor (dev)` (운영 App과 구분되는 이름 권장)
3. 워크스페이스: **Madup 워크스페이스 선택** (본인 매드업 이메일로 도메인 검증 통과시키기 위함)
4. **Create App** 클릭

> 매드업 워크스페이스에 일반 멤버도 App 생성 가능 (Distribute는 admin 승인 필요하지만 SSO 테스트에는 불필요).

### 2. OAuth & Permissions 설정

좌측 **OAuth & Permissions** → 아래 두 가지 설정.

**Redirect URLs** — `Add New Redirect URL`로 **Supabase 콜백 한 개만** 추가:
```
https://<your-supabase-project>.supabase.co/auth/v1/callback
```

`<your-supabase-project>`는 Supabase Dashboard → Authentication → Providers → Slack(OIDC) Enable 시 화면에 표시되는 콜백 URL과 일치.

> **`madup-token-monitor://auth/callback` 은 Slack에 등록하지 않습니다.** Slack은 https 콜백 외 custom URI scheme에 PKCE를 강제합니다. 우리 흐름에선 Slack이 직접 데스크톱 앱으로 redirect하지 않고 Supabase가 중계합니다. custom URI는 **Supabase 측 화이트리스트**에만 등록 — 다음 단계 참고.

**User Token Scopes** — `Add an OAuth Scope`로 세 개 추가:
- `openid`
- `email`
- `profile`

> User Token Scopes에만 추가. Bot Token Scopes는 비워둬도 됨.

**Install to Workspace** 클릭 → **허용**.

### 3. Client ID / Secret 복사

좌측 **Basic Information** → **App Credentials**:
- Client ID 복사
- Client Secret → **Show** → 복사

### 4. Supabase에 입력

1. https://supabase.com/dashboard → 프로젝트 선택
2. **Authentication** → **Providers** → **Slack (OIDC)** **Enable** 토글 ON
3. Client ID, Client Secret 붙여넣기
4. 화면에 표시된 **Callback URL** 을 복사해서 Slack App의 Redirect URLs와 일치하는지 한 번 더 확인 (불일치 시 Slack App에 추가)
5. **Save**

### 4-a. Supabase URL Configuration — custom URI 화이트리스트

Slack은 데스크톱 앱의 custom URI(`madup-token-monitor://`)에 직접 redirect하지 않지만, **Supabase는 사용자 토큰을 그 URI로 forward**합니다. Supabase는 화이트리스트에 등록된 URL로만 forward하므로:

1. **Authentication** → **URL Configuration**
2. **Redirect URLs** 섹션 → **Add URL**
3. 입력: `madup-token-monitor://auth/callback`
4. **Save**

> **Site URL** 칸은 비우거나 `http://localhost:1420` 으로 둬도 됨 — 데스크톱 앱은 Site URL을 거의 안 씀.

### 5. 앱 환경변수

`.env`:
```env
VITE_SUPABASE_URL=https://<your-supabase-project>.supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=sb_publishable_...
```

> Supabase Dashboard → Settings → API 에서 **Publishable key**(`sb_publishable_...`)만 복사. **Secret key**는 절대 넣지 말 것 (서버 어드민 권한 = DB 전체 접근).
>
> Slack Client ID/Secret은 **Supabase Provider 설정에만** 입력. 앱 측에는 절대 노출 X.

### 6. 동작 확인

```bash
pnpm tauri dev
```

→ 로그인 페이지 → **Slack으로 로그인** 클릭 → 외부 브라우저에서 매드업 워크스페이스 인증 → `madup-token-monitor://auth/callback?code=...` 로 리다이렉트 → 앱이 포그라운드로 돌아오며 로그인 완료.

---

## 인증 후 안내 페이지 (선택, 권장)

기본 흐름에서는 외부 브라우저 탭이 자동으로 닫히지 않습니다 (OS가 deep-link를 가로채면서 브라우저 navigate를 cancel — 표준 동작). 사용자에게 "로그인 완료. 앱으로 돌아갔습니다." 안내를 보여주려면 정적 success 페이지를 외부에 호스팅해서 두 단계 redirect로 연결합니다.

```
Slack → Supabase → https://[hosted]/auth-callback/   (안내 페이지)
                          ↓ JS가 토큰 fragment 받아 deep-link로 forward
                       madup-token-monitor:// (앱이 받음)
```

리포지토리에 `docs/auth-callback/index.html` 정적 페이지가 미리 준비되어 있습니다.

### 호스팅 옵션 (가장 간단한 순)

**Option 1 — GitHub Pages**
1. 리포지토리를 GitHub에 push
2. **Settings → Pages** → **Source: Deploy from a branch** → branch `main`, folder `/docs`
3. 1~2분 후 `https://<github-username>.github.io/<repo>/auth-callback/` 접근 가능

**Option 2 — Cloudflare Pages**
1. https://pages.cloudflare.com → Connect 리포지토리
2. Build output: `docs`
3. 즉시 `https://<project>.pages.dev/auth-callback/` 발급

**Option 3 — Supabase Storage**
1. Storage → Public bucket `auth-page` 생성
2. `docs/auth-callback/index.html` 업로드
3. URL: `https://<project>.supabase.co/storage/v1/object/public/auth-page/index.html`

### 배포 후 설정

1. `.env`에 추가:
   ```env
   VITE_AUTH_SUCCESS_URL=https://<your-host>/auth-callback/
   ```
2. Supabase Dashboard → Authentication → URL Configuration → Redirect URLs에 위 URL **추가**
3. `pnpm tauri build` 다시 → 새 .app 실행 → 로그인 시도
4. 이제 인증 완료 시 외부 브라우저에 "로그인 완료" 카드 표시 + 앱 자동 활성화

---

## Path B — 운영 전환 (사내 App으로 교체)

테스트가 끝나고 사내 표준 App으로 교체할 때.

### 핵심 — 코드는 한 줄도 안 바뀜

교체 시 변경되는 것은 단 하나, **Supabase Auth Provider의 Client ID/Secret 값**.

| 변경 필요 | 변경 불필요 |
|----------|------------|
| Supabase Authentication → Providers → Slack(OIDC) → Client ID, Client Secret | 앱 코드, `.env`, deep-link scheme, DB 마이그레이션 |

### 사내 IT(또는 사내 App 관리자)에게 보낼 요청 메시지

아래를 그대로 복붙해서 사내 채널/DM에 전달:

```
[요청] 기존 사내 Slack App 'XX봇'에 madup-token-monitor 로그인용 설정 추가

영향 범위: User Scope 추가 + Redirect URL 추가만. 기존 봇 동작/봇 토큰에는 영향 없음.

추가해주실 항목:
1. OAuth & Permissions → Redirect URLs (기존 URL은 지우지 말고 추가만)
   - https://<supabase-project>.supabase.co/auth/v1/callback
   (madup-token-monitor:// custom URI는 Slack 등록 불필요 — Supabase 측 화이트리스트로만 처리)
2. OAuth & Permissions → User Token Scopes
   - openid
   - email
   - profile
3. Reinstall to Workspace 후 Client ID / Client Secret 전달
   (Client Secret은 1Password 또는 Slack DM으로 안전하게)

근거: 매드업 사내 토큰 모니터 데스크톱 앱의 SSO 로그인.
참고 문서: docs/SLACK_APP_SETUP.md (Path B 섹션)
```

### 받은 후 교체 절차

1. Supabase Dashboard → Authentication → Providers → Slack(OIDC)
2. Client ID, Client Secret을 새 값(사내 App)으로 **덮어쓰기**
3. **Save**
4. 앱 재시작 → 로그인 흐름 재테스트

### 개발용 App 정리 (선택)

운영 전환 후 dev App은 삭제하거나 비활성화:
- https://api.slack.com/apps → 본인이 만든 App → **Settings** → **Basic Information** → 페이지 맨 아래 **Delete App**

---

## 문의하기 게시 봇 (Bot Token)

앱의 [문의하기]는 Supabase Edge Function `inquiry` 가 봇 토큰으로 슬랙 채널에 올린다(`docs/SUPABASE_SETUP.md` 10절).
로그인용 User Token Scopes 와 별개다. 어느 채널·어느 봇을 쓸지는 정하늘 결정(추천: 토큰 모니터 전용 비공개 채널 + 토큰 모니터 App 에 봇 스코프 추가).

1. 사용할 App → **OAuth & Permissions** → **Bot Token Scopes** 에 추가:
   - `chat:write` — 본 메시지·스레드 글, 글 게시 실패 시 본 메시지 삭제(봇이 쓴 글만 지울 수 있음)
   - `files:write` — 스레드에 이미지 올리기(`files.getUploadURLExternal` / `files.completeUploadExternal`)
   - 그 밖의 스코프(채널 읽기, `users:read.email` 멘션 등)는 넣지 않는다. 함수는 멘션을 쓰지 않는다.
2. **Reinstall to Workspace** → 발급된 **Bot User OAuth Token** 을 Supabase 시크릿 `SLACK_BOT_TOKEN` 으로만 등록(앱 `.env`·코드·문서에 쓰지 않는다).
3. 문의 채널에 봇을 초대(`/invite @앱이름`)하고 채널 ID 를 시크릿 `SLACK_INQUIRY_CHANNEL_ID` 로 등록. 봇이 멤버가 아니면 `not_in_channel` 로 502.
4. 기존 로그인 설정(User Token Scopes·Redirect URL·Supabase Slack Provider)은 바꾸지 않는다.

토큰 회전: 슬랙에서 재발급 → `supabase secrets set SLACK_BOT_TOKEN=...` 만 바꾸면 된다(함수 재배포 불필요).

---

## 매드업 워크스페이스 제한 (선택, Path A/B 공통)

기본적으로 `0001_init.sql` 트리거가 `@madup.com` 이메일만 허용합니다. 추가로 Slack 워크스페이스 ID로도 제한하고 싶다면:

1. Slack API 콘솔에서 매드업 워크스페이스 `team_id` 확인 (예: `T0XXXXXX`)
2. Supabase SQL Editor에서:

```sql
create or replace function public.validate_madup_workspace()
returns trigger as $$
begin
  if new.raw_user_meta_data->>'provider_id' is not null
     and new.raw_user_meta_data->>'team_id' is distinct from 'T0XXXXXX' then
    raise exception 'Slack 워크스페이스가 매드업이 아닙니다.';
  end if;
  return new;
end;
$$ language plpgsql security definer;
```

---

## 트러블슈팅

| 증상 | 원인 / 해결 |
|------|-----------|
| `redirect_uri_mismatch` | Slack App의 Redirect URLs에 Supabase 콜백(`https://...supabase.co/auth/v1/callback`)이 정확히 등록됐는지, 그리고 Supabase URL Configuration의 Redirect URLs에 `madup-token-monitor://auth/callback`이 추가됐는지 확인. 끝의 `/` 유무까지 일치시킬 것. |
| Slack에서 "사용자 지정 URI 체계 PKCE 활성화" 경고 | `madup-token-monitor://`는 Slack에 등록하지 말 것. Supabase 콜백(https)만 Slack에 등록하고 custom URI는 Supabase URL Configuration에 등록 (4-a 단계). |
| 로그인 후 앱이 안 열림 | macOS는 자동, Windows는 첫 실행 시 deep-link 등록. dev 모드에서는 `pnpm tauri dev` 재시작 한 번 필요. |
| `email_provider_disabled` 또는 Slack 옵션 미표시 | Supabase Authentication → Providers → Slack(OIDC) 토글 OFF. ON 후 Save. |
| 매드업 외 이메일로 가입됨 | `0001_init.sql` 트리거 미적용. Supabase SQL Editor에서 `\df+ public.validate_email_domain` 으로 트리거 함수 존재 확인. |
| Path A에서 다른 매드업 동료가 본인 dev App 콜백을 안 받음 | dev App이 Distribute되지 않아서. 본인 단독 테스트만 가능. 여러 명 테스트하려면 Path B로 전환 필요. |

---

문의: 개발팀 Slack 채널 `#dev-infra`
