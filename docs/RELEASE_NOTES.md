# 릴리즈 노트

버전별 패치 내역. 최신 버전이 위. README 의 "최근 패치" 섹션은 이 파일의 맨 위 항목만 요약한다.
설치 파일은 [GitHub Releases](https://github.com/madup-dct/madup-token-monitor/releases) 참고.

## 미발행 (다음 버전)

### 수집 범위 확대

- `CLAUDE_CONFIG_DIR`로 계정을 나눠 쓰는 Claude Code 폴더(`~/.claude-sub`, `~/.claude-work` 등 `~/.claude-*/projects`)의 로그도 수집합니다. 이전에는 `~/.claude/projects`만 읽었습니다. 앱 실행 뒤 새로 생긴 폴더는 5분 주기 재스캔 때 찾아 실시간 감시에 추가합니다. 심볼릭 링크로 같은 폴더를 가리키면 한 번만 읽습니다.
- Hermes Agent 사용량(`~/.hermes/state.db`)을 새 소스 `hermes`로 수집합니다. 60초마다 읽기 전용으로 확인하고, 세션 누적값의 증가분만 기록해 중복 집계하지 않습니다. 대시보드에서는 "통합"에만 포함되고 Claude, Codex 개별 화면에는 포함되지 않습니다.
  - Hermes가 저장하는 모델 별칭 `opus`, `sonnet`, `haiku`, `fable`은 각각 `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5-2` 단가로 계산합니다.
  - Hermes의 Claude 구독 세션은 Claude Code 로그를 남기지 않으므로 Hermes 쪽에서만 셉니다.
  - Hermes의 `codex app-server` 세션은 본 대화 호출이 Codex 로그로 이미 수집되므로 Hermes 쪽에서 제외하고, Codex 로그에 없는 보조 호출(제목 생성, 대화 압축, background review)만 Hermes 쪽에서 셉니다. 한 번 app-server 세션으로 확인되면 이후에도 계속 제외합니다.
  - Hermes의 Claude 구독 세션 캐시 쓰기는 1시간 캐시 요율(입력 단가의 2배)로 계산합니다. Hermes가 state.db에 기록한 금액과 같은 기준입니다. 다른 공급자(codex-lb 등)는 캐시 TTL 정보가 없어 5분 요율(1.25배)로 계산합니다.
- 업데이트 후 첫 실행 때 보존 기간(이번 달과 직전 2개월) 안의 위 기록이 추가되고 사내 집계로 업로드됩니다.
- Hermes 세션은 첫 확인 때 그때까지의 누적값 전체가 세션의 마지막 활동 시각 하루에 기록됩니다. 오래 이어진 세션이 있으면 그날 비용이 한 번 크게 늘어 보일 수 있습니다. 앱이 꺼져 있던 동안 쌓인 Hermes 사용량도 다음 확인 때 각 세션의 마지막 활동 시각으로 기록됩니다. Hermes가 호출별 시각을 남기지 않기 때문이며, 중복 집계는 아닙니다.

## v0.9.11 (2026-11-18)

### 수정 사항

- Codex 모델 `gpt-6.2-astra`와 `gpt-6.2-sol`이 단가표에 없어 비용이 $0으로 집계되던 문제를 수정했습니다. Codex config 기본 모델이 `gpt-6.2-astra`로 바뀐 뒤의 사용량이 해당됩니다.
  - `gpt-6.2-astra`: 1M 토큰당 입력 $8, 캐시 읽기 $0.40, 출력 $40. 요청 입력이 272K를 넘으면 입력과 캐시 2배, 출력 1.5배 ([공식](https://developers.openai.com/api/docs/models/gpt-6.2-astra)).
  - `gpt-6.2-sol`: 1M 토큰당 입력 $2, 캐시 읽기 $0.10, 출력 $10. 긴 입력 할증 규칙은 위와 같습니다 ([공식](https://developers.openai.com/api/docs/models/gpt-6.2-sol)).
- `gpt-6-astra` 단가($10 / $50)는 그대로 둡니다. 6.2 Astra는 별도 키로 계산되어 이전 세대 단가가 적용되지 않습니다.
- 업데이트 후 첫 실행 때 보존 기간(이번 달과 직전 2개월) 안의 기록 비용이 새 단가표로 다시 계산되고, 이어서 사내 집계로 다시 업로드됩니다. 원격 시간별 집계는 최근 30일만 다시 올라갑니다.
- 금액은 Standard API 단가로 환산한 값이며 ChatGPT 구독 요금과는 다릅니다.

## v0.9.10 (2026-11-13)

### 수정 사항

- Codex 모델 `gpt-6.1-sol`과 `gpt-6-luna`가 단가표에 없어 비용이 $0으로 집계되던 문제를 수정했습니다. `codex exec`로 실행한 Codex 사용량이 주로 해당됩니다.
  - `gpt-6.1-sol`: 1M 토큰당 입력 $2, 캐시 읽기 $0.10, 출력 $10. 요청 입력이 272K를 넘으면 입력과 캐시 2배, 출력 1.5배 ([공식](https://developers.openai.com/api/docs/models/gpt-6.1-sol)).
  - `gpt-6-luna`: 1M 토큰당 입력 $0.10, 캐시 읽기 $0.01, 출력 $0.50. 긴 입력 할증 규칙은 위와 같습니다 ([공식](https://developers.openai.com/api/docs/models/gpt-6-luna)).
- 업데이트 후 첫 실행 때 보존 기간(이번 달과 직전 2개월) 안의 기록 비용이 새 단가표로 다시 계산되고, 이어서 사내 집계로 다시 업로드됩니다. 원격 시간별 집계는 최근 30일만 다시 올라가므로 그보다 오래된 시간별 행에는 이전 비용이 남습니다. 일자별 집계는 전부 갱신됩니다.
- `gpt-reserve`는 공식 단가 페이지가 없어 이번에도 $0으로 남습니다.
- 금액은 Standard API 단가로 환산한 값이며 ChatGPT 구독 요금과는 다릅니다.

## v0.9.9 — 2026-09-11

### Windows 설치 파일 추가 (2026-11-02)

- `madup-token-monitor_0.9.9_x64-setup.exe`와 `.sig`를 이 릴리즈에 추가하고 `latest.json`에 Windows 항목을 넣었습니다. 앱 코드는 v0.9.9 태그와 같고 macOS 파일은 바뀌지 않았습니다.
- v0.8.1부터 Windows 파일이 없어 업데이트가 멈춰 있던 기존 Windows 설치본도 자동 업데이트로 v0.9.9를 받게 됩니다(미검증).
- Windows 빌드는 계속 BETA입니다. GitHub Actions에서 무인 설치와 실행 30초 유지까지만 확인했고, 실기기 로그인(딥링크 콜백)과 v0.7.0에서의 자동 업데이트는 검증하지 않았습니다.

### 수정 사항

- **Codex 비용 교정**: 2026-09-11 OpenAI 공식 Standard API 단가를 반영했습니다. 아래 단위는 100만 토큰당 달러(입력 / 출력)입니다.
  - GPT-5.6 Sol: $5 / $30 → $4 / $20. `gpt-5.6` 별칭에도 같은 단가를 적용합니다. Sol 프로모션은 최소 2026-11-21까지입니다.
  - GPT-5.6 Terra: $2.5 / $15 → $2 / $12.
  - GPT-5.6 Luna: $1 / $6 → $0.2 / $1.2.
  - GPT-5.2-Codex·o3·o1-mini 단가와 GPT-4.1·GPT-4o·o 계열·Codex Mini의 캐시 읽기 할인율을 교정했습니다.
- **긴 입력 할증 반영**: GPT-5.6·5.5/Pro·5.4/Pro도 요청 입력이 캐시를 포함해 272K를 초과하면 입력·캐시 2배, 출력 1.5배 요율을 적용합니다.
- **캐시 쓰기 비용 반영**: Codex의 `cache_write_input_tokens`를 일반 입력에서 분리하고 1.25배 요율로 계산합니다. 추론 토큰은 기존대로 출력에 포함하며 다시 더하지 않습니다.
- **기존 기록 보정**: 단가 변경은 업데이트 후 첫 실행에서 저장된 기록에 소급됩니다. 캐시 쓰기 분리는 원본 로그가 남아 있는 보존기간 내 기록을 백그라운드에서 다시 읽어 복구합니다. 행 ID·토큰 총합은 유지하고 다음 동기화에 반영합니다.
- **오래된 Codex 한도 표시 교정**: 모델별 마지막 관측 후 30분이 지났거나 리셋된 한도는 “갱신 대기”로 표시합니다. 다른 모델의 새 관측이 오래된 한도를 최신처럼 보이게 하지 않습니다. 예전 서버 기록에 모델별 관측시각이 없으면 새 관측을 기다립니다.

### 계산 기준과 보정 범위

- 표시 비용은 현재 Standard API 단가로 환산한 값이며 구독료·크레딧·Fast/Batch/Flex 요금은 포함하지 않습니다. 모델과 캐시·긴 입력 비중에 따라 교정 후 비용은 올라가거나 내려갈 수 있습니다.
- 원본 로그가 사라진 기록은 캐시 쓰기를 분리 복구할 수 없습니다. 원격 시간별 집계 재업로드는 기존 정책대로 최근 30일이며, 그보다 오래된 시간별 비용은 이전 값이 남을 수 있습니다.
- 단가 출처: [OpenAI 요금표](https://developers.openai.com/api/docs/pricing), [캐시 계산식](https://developers.openai.com/api/docs/guides/prompt-caching), [GPT-5.2-Codex](https://developers.openai.com/api/docs/models/gpt-5.2-codex), [o1-mini](https://developers.openai.com/api/docs/models/o1-mini), [Codex Mini](https://developers.openai.com/api/docs/models/codex-mini-latest).

### 검증

- Rust 85개·프론트엔드 59개 테스트 및 프론트엔드 빌드 통과.
- 캐시 쓰기 분리의 총토큰 보존·272K 경계·재파싱 중복 방지·보정 실패 롤백·동기화 워터마크 처리를 검증했습니다.
- 전체 lint는 기존 오류 138개·경고 2개로 실패합니다. clippy는 변경하지 않은 코드의 기존 경고 6개가 남아 있으며, 엄격 모드(`-D warnings`)는 실패합니다.

## v0.9.8 — 2026-09-10

### 수정 사항

- **Claude 비용 과대 계상 교정**: 공식 단가표와 대조해 2건을 바로잡았습니다. 토큰 수는 그대로이고 비용만 내려갑니다.
  - **Claude Sonnet 5** — 단가표에 키가 없어 이전 세대 단가(입력 $3 / 출력 $15 per MTok)로 계산됐습니다. 공식 단가(입력 $2 / 출력 $10 per MTok) 적용. 사용 패턴과 무관하게 **−33.3%**.
  - **Claude Fable 5.1** — 캐시 읽기 단가가 $1.00 per MTok 으로 계산됐습니다. 공식 단가(캐시 읽기 $0.25 per MTok, 입력 단가의 0.025배) 적용. 캐시 읽기 비중 95% 계정 실측 **−34.7%**. 캐시 비중이 낮을수록 감소폭이 작습니다.
  - MTok = 100만 토큰. 모든 단가는 100만 토큰당 달러입니다.
  - Opus 5 / Opus 4.8 / Fable 5 / Haiku 4.5 는 공식 단가와 일치해 변동 없음. Mythos 5.1 / 5 단가를 추가했습니다.
- **기존 기록 자동 소급**: 업데이트 후 첫 실행에서 로컬 DB 전체를 현재 단가로 재계산하고, 다음 동기화에서 서버 집계(리더보드)를 갱신합니다. 단가표가 바뀐 첫 실행에만 동작합니다 (5만 건 기준 0.2초).
- 교정 후 계산식은 Claude Code `/usage` 의 Session 비용과 같은 리스트 단가 기준입니다. `/usage` 는 현재 세션 1개, 앱은 일자별 전체 세션 누적이라 비교는 같은 세션 기준으로 봐야 합니다.

### 제거

- **Pi 세션 수집 제거**: 사용자가 없어 `~/.pi/agent/sessions` 감시와 Pi 파서를 걷어냈습니다. 이미 수집된 기록은 로컬 DB 에 남습니다.

### 검증

- Rust 78개 테스트 통과, clippy 경고 없음.
- 실제 DB 사본(49,773행)에서 재계산·워터마크 리셋·반복 실행 멱등성 확인.

단가 기준: https://platform.claude.com/docs/en/about-claude/pricing

## v0.9.7 — 2026-09-06

### 수정 사항

- **GPT-6 Astra 비용 누락 수정**: 토큰은 수집됐지만 비용이 0달러로 표시되던 문제를 수정했습니다.
- **기존 기록 자동 복구**: 업데이트 후 앱을 다시 실행하면 저장된 Astra 사용량의 비용을 재계산하고, 동기화 설정에 따라 서버 집계도 갱신합니다. 토큰 수는 유지됩니다.
- **긴 입력 요율 반영**: 요청 입력이 캐시를 포함해 272K 토큰을 초과하면 OpenAI 공식 Standard 요율을 적용합니다. 표시 비용은 API 환산 비용입니다.

변경 내역: https://github.com/madup-dct/madup-token-monitor/pull/7
단가 기준: https://developers.openai.com/api/docs/models/gpt-6-astra

## v0.9.6 — 2026-08-24

- Pi 에서 `openai-codex` 모델을 사용할 때 발생한 토큰 사용량을 수집합니다. (v0.9.8 에서 제거)
- 기존 `~/.pi/agent/sessions` 기록도 앱 시작 시 자동으로 반영합니다.
- 재시작 및 분기 세션에서 동일 응답이 중복 집계되지 않도록 처리했습니다.

## v0.9.5 — 2026-08-24

- GitHub Releases 기반 자동 업데이트를 지원합니다.
