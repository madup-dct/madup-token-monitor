//! Codex 계정 한도를 ChatGPT 백엔드 usage API(`/backend-api/wham/usage`)에서 직접 읽는다.
//!
//! rollout(`sessions/**/*.jsonl`)의 `rate_limits` 는 Codex CLI/Desktop 이 쓸 때만 남는다.
//! Hermes 등 백엔드를 직접 호출하는 클라이언트로 Codex 를 쓰면 rollout 이 없어 한도가
//! 영영 올라오지 않으므로, Claude OAuth usage 와 같은 방식으로 주기 조회해 보강한다.
//! 결과는 rollout 스냅샷과 같은 `CodexRateLimitSnapshot` 으로 정규화해 `limit_id` 기준
//! 최신 관측 병합(merge_snapshots)에 그대로 태운다.
//!
//! 토큰은 `auth.json` 의 access_token 을 읽기만 한다. refresh 는 하지 않는다 — refresh
//! token 은 1회용 회전이라 여기서 갱신하면 Codex CLI 의 로그인을 깨뜨린다. 만료(401)면 조용히
//! 건너뛰고, Codex CLI/Desktop 이 다음에 토큰을 갱신하면 자동으로 다시 읽힌다.

use serde::Deserialize;
use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::codex_limits::{CodexRateLimitSnapshot, RateLimitWindow};

const USAGE_URL: &str = "https://chatgpt.com/backend-api/wham/usage";
/// 성공 후 다음 조회까지 — Claude OAuth usage 10분 캐시보다 짧게, 백엔드 부담은 작게.
const FETCH_INTERVAL: Duration = Duration::from_secs(5 * 60);
/// 401/네트워크 실패 후 재시도까지.
const FAILURE_COOLDOWN: Duration = Duration::from_secs(15 * 60);

static NEXT_FETCH: Mutex<Option<Instant>> = Mutex::new(None);
static CACHE: Mutex<Option<(String, Vec<CodexRateLimitSnapshot>)>> = Mutex::new(None);

#[derive(Deserialize)]
struct AuthFile {
    tokens: Option<AuthTokens>,
}

#[derive(Deserialize)]
struct AuthTokens {
    access_token: Option<String>,
    account_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct UsageResponse {
    plan_type: Option<String>,
    rate_limit: Option<RateLimitDetails>,
    additional_rate_limits: Option<Vec<AdditionalRateLimit>>,
}

#[derive(Debug, Deserialize)]
struct RateLimitDetails {
    primary_window: Option<UsageWindow>,
    secondary_window: Option<UsageWindow>,
}

#[derive(Debug, Deserialize)]
struct AdditionalRateLimit {
    limit_name: Option<String>,
    metered_feature: Option<String>,
    rate_limit: Option<RateLimitDetails>,
}

#[derive(Debug, Deserialize)]
struct UsageWindow {
    used_percent: Option<f64>,
    limit_window_seconds: Option<i64>,
    reset_at: Option<i64>,
}

/// 주기 도래 시 usage API 를 조회해 캐시를 갱신하고, 현재 계정의 캐시 스냅샷을 돌려준다.
/// 블로킹 HTTP — 트레이 폴링 스레드에서만 호출할 것.
pub fn refresh_if_due(home: &Path, account_id: &str) -> Vec<CodexRateLimitSnapshot> {
    let due = NEXT_FETCH
        .lock()
        .ok()
        .is_none_or(|next| (*next).is_none_or(|until| Instant::now() >= until));
    if due {
        let (next, fetched) = match fetch(home, account_id) {
            Ok(snapshots) => (FETCH_INTERVAL, Some(snapshots)),
            Err(error) => {
                eprintln!("[codex-usage-api] fetch skipped: {error}");
                (FAILURE_COOLDOWN, None)
            }
        };
        if let Ok(mut value) = NEXT_FETCH.lock() {
            *value = Some(Instant::now() + next);
        }
        if let (Some(snapshots), Ok(mut cache)) = (fetched, CACHE.lock()) {
            *cache = Some((account_id.to_owned(), snapshots));
        }
    }
    cached_snapshots(account_id)
}

/// 마지막 조회 결과 (네트워크 없음). 계정이 바뀌었으면 빈 값 — 다른 계정 한도를 섞지 않는다.
pub fn cached_snapshots(account_id: &str) -> Vec<CodexRateLimitSnapshot> {
    CACHE
        .lock()
        .ok()
        .and_then(|cache| {
            cache
                .as_ref()
                .filter(|(cached_account, _)| cached_account == account_id)
                .map(|(_, snapshots)| snapshots.clone())
        })
        .unwrap_or_default()
}

fn fetch(home: &Path, account_id: &str) -> Result<Vec<CodexRateLimitSnapshot>, String> {
    let text = fs::read_to_string(home.join("auth.json")).map_err(|e| format!("auth.json: {e}"))?;
    let tokens = serde_json::from_str::<AuthFile>(&text)
        .ok()
        .and_then(|auth| auth.tokens)
        .ok_or("auth.json has no tokens")?;
    let token = tokens
        .access_token
        .filter(|value| !value.trim().is_empty())
        .ok_or("auth.json has no access_token")?;
    // auth.json 의 계정이 한도 업로드 대상 계정과 다르면(로그인 전환 중) 조회하지 않는다.
    if tokens
        .account_id
        .as_deref()
        .is_some_and(|id| id != account_id)
    {
        return Err("auth.json account changed".to_owned());
    }
    let response = ureq::get(USAGE_URL)
        .set("Authorization", &format!("Bearer {token}"))
        .set("ChatGPT-Account-ID", account_id)
        .set("Accept", "application/json")
        .set("User-Agent", "codex-cli")
        .timeout(Duration::from_secs(15))
        .call();
    let body: UsageResponse = match response {
        Ok(r) => r.into_json().map_err(|e| format!("JSON parse: {e}"))?,
        Err(ureq::Error::Status(code, _)) => return Err(format!("HTTP {code}")),
        Err(ureq::Error::Transport(e)) => return Err(format!("Transport: {e}")),
    };
    Ok(snapshots_from_response(
        &body,
        chrono::Utc::now().timestamp_millis(),
    ))
}

fn snapshots_from_response(body: &UsageResponse, observed_at: i64) -> Vec<CodexRateLimitSnapshot> {
    let mut snapshots = Vec::new();
    if let Some(snapshot) = body
        .rate_limit
        .as_ref()
        .and_then(|limit| snapshot("codex", None, body, limit, observed_at))
    {
        snapshots.push(snapshot);
    }
    for extra in body.additional_rate_limits.iter().flatten() {
        // rollout 의 모델별 limit_id(metered feature)와 같은 키로 맞춰 병합되게 한다.
        let Some(limit_id) = extra
            .metered_feature
            .clone()
            .or_else(|| extra.limit_name.clone())
            .filter(|id| !id.trim().is_empty() && id != "codex")
        else {
            continue;
        };
        if let Some(snapshot) = extra.rate_limit.as_ref().and_then(|limit| {
            snapshot(
                &limit_id,
                extra.limit_name.clone(),
                body,
                limit,
                observed_at,
            )
        }) {
            snapshots.push(snapshot);
        }
    }
    snapshots
}

fn snapshot(
    limit_id: &str,
    limit_name: Option<String>,
    body: &UsageResponse,
    limit: &RateLimitDetails,
    observed_at: i64,
) -> Option<CodexRateLimitSnapshot> {
    let primary = limit.primary_window.as_ref().and_then(window);
    let secondary = limit.secondary_window.as_ref().and_then(window);
    if primary.is_none() && secondary.is_none() {
        return None;
    }
    Some(CodexRateLimitSnapshot {
        limit_id: limit_id.to_owned(),
        limit_name,
        plan_type: body.plan_type.clone(),
        primary,
        secondary,
        observed_at,
    })
}

fn window(raw: &UsageWindow) -> Option<RateLimitWindow> {
    let used_percent = raw.used_percent?;
    let seconds = raw.limit_window_seconds?;
    let resets_at = raw.reset_at?;
    if !used_percent.is_finite()
        || !(0.0..=100.0).contains(&used_percent)
        || seconds <= 0
        || resets_at <= 0
    {
        return None;
    }
    Some(RateLimitWindow {
        used_percent,
        window_minutes: seconds / 60,
        resets_at,
    })
}

#[cfg(test)]
mod tests {
    use super::{snapshots_from_response, UsageResponse};

    fn parse(json: &str) -> UsageResponse {
        serde_json::from_str(json).expect("valid usage json")
    }

    #[test]
    fn maps_weekly_only_pro_plan_to_codex_snapshot() {
        // 2026-12-04 실측 응답 형태 (pro: primary 에 주간 창만).
        let body = parse(
            r#"{"plan_type":"pro","rate_limit":{"allowed":true,"limit_reached":false,
                "primary_window":{"used_percent":12,"limit_window_seconds":604800,
                "reset_after_seconds":522864,"reset_at":1796890399},"secondary_window":null},
                "additional_rate_limits":null,"credits":{"has_credits":false}}"#,
        );
        let snapshots = snapshots_from_response(&body, 1_000);
        assert_eq!(snapshots.len(), 1);
        let codex = &snapshots[0];
        assert_eq!(codex.limit_id, "codex");
        assert_eq!(codex.plan_type.as_deref(), Some("pro"));
        assert_eq!(codex.observed_at, 1_000);
        let primary = codex.primary.as_ref().expect("primary");
        assert_eq!(primary.window_minutes, 10_080);
        assert_eq!(primary.resets_at, 1_796_890_399);
        assert!((primary.used_percent - 12.0).abs() < f64::EPSILON);
        assert!(codex.secondary.is_none());
    }

    #[test]
    fn maps_session_weekly_and_model_scoped_limits() {
        let body = parse(
            r#"{"plan_type":"plus","rate_limit":{
                "primary_window":{"used_percent":40.5,"limit_window_seconds":18000,"reset_at":100},
                "secondary_window":{"used_percent":7,"limit_window_seconds":604800,"reset_at":200}},
                "additional_rate_limits":[
                  {"limit_name":"GPT-5.3-Codex-Spark","metered_feature":"codex_bengalfox",
                   "rate_limit":{"primary_window":{"used_percent":3,"limit_window_seconds":604800,"reset_at":300},
                                 "secondary_window":null}},
                  {"limit_name":"broken","metered_feature":"x","rate_limit":{"primary_window":null}}]}"#,
        );
        let snapshots = snapshots_from_response(&body, 5);
        assert_eq!(snapshots.len(), 2);
        assert_eq!(snapshots[0].primary.as_ref().unwrap().window_minutes, 300);
        assert_eq!(
            snapshots[0].secondary.as_ref().unwrap().window_minutes,
            10_080
        );
        assert_eq!(snapshots[1].limit_id, "codex_bengalfox");
        assert_eq!(
            snapshots[1].limit_name.as_deref(),
            Some("GPT-5.3-Codex-Spark")
        );
    }

    #[test]
    fn rejects_invalid_windows_and_empty_payload() {
        let body = parse(
            r#"{"rate_limit":{"primary_window":{"used_percent":120,"limit_window_seconds":18000,"reset_at":1}}}"#,
        );
        assert!(snapshots_from_response(&body, 1).is_empty());
        assert!(snapshots_from_response(&parse("{}"), 1).is_empty());
    }
}
