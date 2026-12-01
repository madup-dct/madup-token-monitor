//! Hermes Agent 사용량 수집 — `~/.hermes/state.db` 를 읽기 전용으로 폴링해 `usage_events`
//! 에 source="hermes" 로 넣는다.
//!
//! Hermes 는 JSONL 로그가 없고 세션별 누적 카운터만 SQLite 에 둔다. 누적값을 그대로 넣으면
//! 폴링마다 중복되므로, 이미 옮긴 양을 `hermes_baselines`(로컬 DB) 에 기록해 두고
//! 증가분(delta)만 새 행으로 추가한다. 행을 덮어쓰지 않는 이유: 증분 sync 가 MAX(id)
//! 워터마크로 변경을 찾으므로 in-place UPDATE 는 Supabase 에 반영되지 않는다.
//!
//! Hermes 소스(`~/.hermes/hermes-agent`, 2026-12-01 확인) 기준 집계 규칙:
//! - `session_model_usage` 가 정본이다. `update_token_counts` 가 API 호출마다 그 순간의
//!   모델로 이 표에 delta 를 쌓고(`persistence/sqlite/conversation/_store/usage.py`),
//!   `record_auxiliary_usage`(vision·compression·title 생성·background review)는 `sessions`
//!   카운터를 건드리지 않고 이 표에만 쓴다. 그래서 `sessions` 만 읽으면 보조 호출이 빠지고
//!   세션 중 /model 전환분이 첫 모델로 몰린다. 이 표가 없거나 세션 행이 없을 때만
//!   (구버전 DB) `sessions` 카운터를 쓴다.
//! - `parent_session_id` 자식 세션(위임 subagent, 압축 연속 세션, /branch)은 자기 토큰만
//!   가진다. 자식 행은 토큰 컬럼 없이 INSERT 되고(`_store/compression.py`
//!   `_publish_child_session_row`), 위임 자식은 자기 session_id 로 usage 를 쌓으며 부모로
//!   합산하지 않는다(`agent/subagents/child_run.py` 는 진행 표시용 이벤트로만 보고).
//!   Hermes 자체 집계(`usage_analytics.session_usage_totals`)도 부모 여부와 무관하게 모든 행을
//!   더한다. 따라서 세션마다 따로 더해도 중복이 없다. (`usage_totals` 가 parent IS NULL 로
//!   거르는 것은 루트 세션만 보여 주는 사이드바 목록과 합계를 맞추기 위함이다.)
//! - `input_tokens` 는 캐시를 뺀 일반 입력이고(`agent/usage_pricing.py::normalize_usage`),
//!   `reasoning_tokens` 는 `output_tokens` 에 이미 포함된 부분집합이라 더하지 않는다.
//!
//! 다른 수집 경로와의 중복:
//! - Claude 구독 풀 세션(billing_provider `claude-subscription-directsdk-experimental`)은
//!   플러그인이 `claude -p ... --no-session-persistence` 로 실행하므로
//!   (`~/.hermes/plugins/claude-subscription-directsdk-experimental/directsdk.py`) Claude Code
//!   JSONL 이 생기지 않는다. 2026-12-01 실측에서도 `~/.claude-sub/projects` 에 그 작업
//!   폴더 이름의 프로젝트가 없었다. 그래서 Hermes 쪽에서 센다.
//! - codex-lb(billing_provider `custom`) 세션은 HTTP 로 직접 호출해 Codex CLI 로그가 없다.
//! - Hermes 의 `codex app-server` 런타임은 공유 Codex 홈(기본 `~/.codex`)에 rollout 을 남겨
//!   Codex 수집기가 이미 센다(`agent/codex_runtime.py`). 이런 세션은
//!   `model_config.codex_thread_id` 키가 있어 Hermes 쪽에서 제외한다.

use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use crate::models::UsageEvent;

pub const SOURCE: &str = "hermes";

/// 폴링 간격. Hermes 세션은 진행 중에도 누적값이 계속 바뀐다.
pub const POLL_INTERVAL: Duration = Duration::from_secs(60);

/// Hermes 가 쓰기 중이어도 WAL 읽기는 막히지 않는다. 복구 중 잠금만 짧게 기다린다.
const READ_BUSY_TIMEOUT: Duration = Duration::from_millis(2000);

pub fn state_db_path(home: &Path) -> PathBuf {
    home.join(".hermes").join("state.db")
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Counters {
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub api_calls: i64,
}

impl Counters {
    fn tokens(&self) -> i64 {
        self.input + self.output + self.cache_read + self.cache_write
    }

    fn add(&mut self, other: &Counters) {
        self.input += other.input;
        self.output += other.output;
        self.cache_read += other.cache_read;
        self.cache_write += other.cache_write;
        self.api_calls += other.api_calls;
    }

    fn minus(&self, other: &Counters) -> Counters {
        Counters {
            input: self.input - other.input,
            output: self.output - other.output,
            cache_read: self.cache_read - other.cache_read,
            cache_write: self.cache_write - other.cache_write,
            api_calls: self.api_calls - other.api_calls,
        }
    }

    fn has_negative(&self) -> bool {
        self.input < 0
            || self.output < 0
            || self.cache_read < 0
            || self.cache_write < 0
            || self.api_calls < 0
    }

    fn clamp_non_negative(&self) -> Counters {
        Counters {
            input: self.input.max(0),
            output: self.output.max(0),
            cache_read: self.cache_read.max(0),
            cache_write: self.cache_write.max(0),
            api_calls: self.api_calls.max(0),
        }
    }

    fn exceeds_tokens(&self, other: &Counters) -> bool {
        self.input > other.input
            || self.output > other.output
            || self.cache_read > other.cache_read
            || self.cache_write > other.cache_write
    }
}

/// (Hermes 세션, Hermes 모델 문자열) 하나의 누적 카운터.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Bucket {
    pub session_id: String,
    pub model: String,
    pub ts_ms: i64,
    pub totals: Counters,
}

impl Bucket {
    fn key(&self) -> String {
        format!("{}:{}", self.session_id, self.model)
    }
}

struct SessionRow {
    id: String,
    model: Option<String>,
    started_at: f64,
    activity_at: f64,
    totals: Counters,
    via_codex_app_server: bool,
}

struct ModelUsageRow {
    session_id: String,
    model: String,
    last_seen: Option<f64>,
    totals: Counters,
}

/// 같은 내용을 60초마다 다시 찍지 않도록 키당 한 번만 로그한다.
fn log_once(key: String, message: impl FnOnce() -> String) {
    static SEEN: Mutex<Option<HashSet<String>>> = Mutex::new(None);
    let mut seen = SEEN.lock().unwrap_or_else(|e| e.into_inner());
    if seen.get_or_insert_with(HashSet::new).insert(key) {
        eprintln!("[hermes] {}", message());
    }
}

/// Hermes 모델 문자열 → 단가표 모델 id. 저장 시점에 풀어 둔다: recalc 는 저장된 model 로
/// 재계산하므로 `opus` 같은 별칭을 그대로 두면 단가표 갱신 때 비용이 0 이 된다.
/// 별칭 표는 Claude 구독 플러그인의 `model_catalog.py::ALIASES` 와 같게 유지한다.
pub(crate) fn resolve_model(raw: &str) -> String {
    let trimmed = raw.trim();
    let base = trimmed.strip_suffix("[1m]").unwrap_or(trimmed);
    // OpenRouter 식 `anthropic/claude-sonnet-5` → `claude-sonnet-5`.
    let base = base.rsplit('/').next().unwrap_or(base);
    let alias = match base {
        "opus" => Some("claude-opus-5-5"),
        "sonnet" => Some("claude-sonnet-5-5"),
        "haiku" => Some("claude-haiku-5-5"),
        "fable" => Some("claude-fable-5-2"),
        _ => None,
    };
    if let Some(model) = alias {
        return model.to_owned();
    }
    if ["opus-", "sonnet-", "haiku-", "fable-", "mythos-"]
        .iter()
        .any(|family| base.starts_with(family))
    {
        return format!("claude-{}", base.replace('.', "-"));
    }
    if base.is_empty() {
        "unknown".to_owned()
    } else {
        base.to_owned()
    }
}

fn secs_to_ms(secs: f64) -> i64 {
    (secs * 1000.0) as i64
}

/// state.db 를 읽기 전용으로 열어 보존 컷오프 이후 활동한 세션의 누적 카운터를 읽는다.
/// 두 표를 한 읽기 트랜잭션(같은 스냅샷)에서 읽고 바로 닫는다.
pub(crate) fn read_buckets(path: &Path, cutoff_secs: f64) -> rusqlite::Result<Vec<Bucket>> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(READ_BUSY_TIMEOUT)?;
    let tx = conn.unchecked_transaction()?;

    let active =
        "(COALESCE(s.last_activity_at, s.ended_at, s.started_at) >= ?1 OR s.started_at >= ?1)";
    let sessions: Vec<SessionRow> = {
        let mut stmt = tx.prepare(&format!(
            "SELECT s.id, s.model, s.started_at,
                    COALESCE(s.last_activity_at, s.ended_at, s.started_at),
                    COALESCE(s.input_tokens, 0), COALESCE(s.output_tokens, 0),
                    COALESCE(s.cache_read_tokens, 0), COALESCE(s.cache_write_tokens, 0),
                    COALESCE(s.api_call_count, 0),
                    CASE WHEN json_valid(s.model_config)
                         THEN json_type(s.model_config, '$.codex_thread_id') END IS NOT NULL
             FROM sessions s
             WHERE {active}"
        ))?;
        let rows = stmt.query_map(params![cutoff_secs], |r| {
            Ok(SessionRow {
                id: r.get(0)?,
                model: r.get(1)?,
                started_at: r.get(2)?,
                activity_at: r.get(3)?,
                totals: Counters {
                    input: r.get(4)?,
                    output: r.get(5)?,
                    cache_read: r.get(6)?,
                    cache_write: r.get(7)?,
                    api_calls: r.get(8)?,
                },
                via_codex_app_server: r.get(9)?,
            })
        })?;
        rows.collect::<rusqlite::Result<_>>()?
    };

    let has_model_usage: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master
                       WHERE type = 'table' AND name = 'session_model_usage')",
        [],
        |r| r.get(0),
    )?;
    let usage: Vec<ModelUsageRow> = if has_model_usage {
        let mut stmt = tx.prepare(&format!(
            "SELECT u.session_id, u.model, MAX(u.last_seen),
                    SUM(u.input_tokens), SUM(u.output_tokens),
                    SUM(u.cache_read_tokens), SUM(u.cache_write_tokens),
                    SUM(u.api_call_count)
             FROM session_model_usage u
             JOIN sessions s ON s.id = u.session_id
             WHERE {active}
             GROUP BY u.session_id, u.model"
        ))?;
        let rows = stmt.query_map(params![cutoff_secs], |r| {
            Ok(ModelUsageRow {
                session_id: r.get(0)?,
                model: r.get(1)?,
                last_seen: r.get(2)?,
                totals: Counters {
                    input: r.get(3)?,
                    output: r.get(4)?,
                    cache_read: r.get(5)?,
                    cache_write: r.get(6)?,
                    api_calls: r.get(7)?,
                },
            })
        })?;
        rows.collect::<rusqlite::Result<_>>()?
    } else {
        log_once("no-session-model-usage".into(), || {
            "session_model_usage table missing; using sessions counters only (auxiliary calls not visible)"
                .into()
        });
        Vec::new()
    };
    tx.commit()?;

    Ok(build_buckets(sessions, usage))
}

fn build_buckets(sessions: Vec<SessionRow>, usage: Vec<ModelUsageRow>) -> Vec<Bucket> {
    let mut usage_by_session: HashMap<String, Vec<ModelUsageRow>> = HashMap::new();
    for row in usage {
        usage_by_session
            .entry(row.session_id.clone())
            .or_default()
            .push(row);
    }

    let mut buckets = Vec::new();
    for session in sessions {
        if session.via_codex_app_server {
            log_once(format!("app-server:{}", session.id), || {
                format!(
                    "session {} ran through codex app-server; its tokens are collected from Codex rollouts",
                    session.id
                )
            });
            continue;
        }
        let rows = usage_by_session.remove(&session.id).unwrap_or_default();
        if rows.is_empty() {
            if session.totals.tokens() > 0 {
                let model = session
                    .model
                    .filter(|m| !m.trim().is_empty())
                    .unwrap_or_else(|| "unknown".to_owned());
                buckets.push(Bucket {
                    session_id: session.id,
                    model,
                    ts_ms: secs_to_ms(session.activity_at.max(session.started_at)),
                    totals: session.totals,
                });
            }
            continue;
        }

        let mut usage_sum = Counters::default();
        for row in &rows {
            usage_sum.add(&row.totals);
        }
        if session.totals.exceeds_tokens(&usage_sum) {
            // session_model_usage 를 거치지 않는 쓰기 경로가 생겼다는 신호. 두 표를 더하면 중복이
            // 될 수 있어 정본(session_model_usage)만 센다.
            log_once(format!("residual:{}", session.id), || {
                format!(
                    "session {} counters exceed session_model_usage ({:?} > {:?}); counting session_model_usage only",
                    session.id, session.totals, usage_sum
                )
            });
        }
        for row in rows {
            let seen = row.last_seen.unwrap_or(session.activity_at);
            buckets.push(Bucket {
                session_id: session.id.clone(),
                model: row.model,
                ts_ms: secs_to_ms(seen.max(session.started_at)),
                totals: row.totals,
            });
        }
    }
    buckets
}

/// 누적 증가분을 API 호출 수만큼 나눈 행으로 만든다. 요청 단위 행이어야
/// `calc_cost_usd` 의 272K 초과(long context) 요율이 여러 호출의 합에 잘못 걸리지 않고,
/// 나중에 recalc 가 저장된 행으로 다시 계산해도 같은 값이 나온다.
/// 호출별 실제 크기는 모르므로 평균으로 나눈다(한계: 큰 요청 하나가 평균에 묻힐 수 있다).
fn split_events(bucket: &Bucket, delta: &Counters) -> Vec<UsageEvent> {
    let parts = delta.api_calls.clamp(1, delta.tokens().max(1));
    let model = resolve_model(&bucket.model);
    if !crate::pricing::has_price(&model) {
        log_once(format!("unpriced:{model}"), || {
            format!("no price for model {model:?}; stored with cost 0 until pricing.json covers it")
        });
    }
    let message_id = format!("hermes:{}", bucket.key());
    let t = &bucket.totals;
    let snapshot = format!(
        "{}:{}:{}:{}:{}",
        t.input, t.output, t.cache_read, t.cache_write, t.api_calls
    );
    (0..parts)
        .map(|i| {
            let share = |total: i64| total / parts + i64::from(i < total % parts);
            let (input, output, cache_read, cache_write) = (
                share(delta.input),
                share(delta.output),
                share(delta.cache_read),
                share(delta.cache_write),
            );
            UsageEvent {
                id: None,
                source: SOURCE.to_owned(),
                model: Some(model.clone()),
                ts: bucket.ts_ms,
                input_tokens: Some(input),
                output_tokens: Some(output),
                cache_read: Some(cache_read),
                cache_write: Some(cache_write),
                // Hermes 는 캐시 쓰기 TTL 을 세션 표에 남기지 않는다. Codex 와 같은 관례로
                // 5m/1h 를 비워 두면 recalc 와 같은 5m(1.25x) 요율로 계산된다.
                cache_write_5m: Some(0),
                cache_write_1h: Some(0),
                cost_usd: Some(crate::pricing::calc_cost_usd(
                    &model,
                    input,
                    output,
                    cache_read,
                    cache_write,
                    0,
                )),
                project: None,
                session_id: Some(bucket.session_id.clone()),
                message_id: Some(message_id.clone()),
                request_id: Some(format!("{snapshot}#{i}")),
            }
        })
        .collect()
}

/// 버킷별 기준점과 비교해 증가분만 `usage_events` 에 넣고 기준점을 갱신한다.
/// 같은 누적값으로 다시 불러도 아무것도 넣지 않는다(멱등). 넣은 행 수를 돌려준다.
pub(crate) fn persist_buckets(
    conn: &Connection,
    buckets: &[Bucket],
    cutoff_ms: i64,
) -> rusqlite::Result<usize> {
    let tx = conn.unchecked_transaction()?;
    let mut inserted = 0usize;
    for bucket in buckets {
        let key = bucket.key();
        let baseline = tx
            .query_row(
                "SELECT input_tokens, output_tokens, cache_read, cache_write, api_calls
                 FROM hermes_baselines WHERE key = ?1",
                params![key],
                |r| {
                    Ok(Counters {
                        input: r.get(0)?,
                        output: r.get(1)?,
                        cache_read: r.get(2)?,
                        cache_write: r.get(3)?,
                        api_calls: r.get(4)?,
                    })
                },
            )
            .optional()?
            .unwrap_or_default();
        if baseline == bucket.totals {
            continue;
        }
        let raw_delta = bucket.totals.minus(&baseline);
        if raw_delta.has_negative() {
            log_once(format!("shrink:{key}"), || {
                format!(
                    "counters for {key} went down ({baseline:?} -> {:?}); counting only growth",
                    bucket.totals
                )
            });
        }
        let delta = raw_delta.clamp_non_negative();
        // 보존 컷오프 이전 활동은 넣지 않고 기준점만 옮긴다(watcher::persist_since 와 같은 규칙).
        if delta.tokens() > 0 && bucket.ts_ms >= cutoff_ms {
            for event in split_events(bucket, &delta) {
                crate::db::insert_usage_event(&tx, &event)?;
                inserted += 1;
            }
        }
        tx.execute(
            "INSERT OR REPLACE INTO hermes_baselines
                (key, input_tokens, output_tokens, cache_read, cache_write, api_calls)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                key,
                bucket.totals.input,
                bucket.totals.output,
                bucket.totals.cache_read,
                bucket.totals.cache_write,
                bucket.totals.api_calls,
            ],
        )?;
    }
    tx.commit()?;
    Ok(inserted)
}

/// 한 번 폴링. state.db 가 없으면(Hermes 미설치) 정상으로 보고 0 을 돌려준다.
pub fn poll_once(hermes_db: &Path, conn: &Connection, cutoff_ms: i64) -> Result<usize, String> {
    if !hermes_db.exists() {
        return Ok(0);
    }
    let buckets = read_buckets(hermes_db, cutoff_ms as f64 / 1000.0)
        .map_err(|e| format!("read {} failed: {e}", hermes_db.display()))?;
    persist_buckets(conn, &buckets, cutoff_ms).map_err(|e| format!("persist failed: {e}"))
}

#[cfg(test)]
mod tests;
