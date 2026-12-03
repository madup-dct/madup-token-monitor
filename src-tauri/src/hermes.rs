//! Hermes Agent 사용량 수집 — `~/.hermes/state.db` 와 프로필별 `~/.hermes/profiles/*/state.db`
//! (`state_dbs`)를 읽기 전용으로 폴링해 `usage_events` 에 source="hermes" 로 넣는다.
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
//!   Codex 수집기가 이미 센다(`agent/codex_runtime.py`, 추론 — 실제 세션으로는 미관측).
//!   그래서 이런 세션의 본 루프 행(task='')은 Hermes 쪽에서 빼고, 보조 호출 행(task!='')은
//!   센다: background review 는 app-server 부모라도 `codex_responses` 로 직접 호출하고
//!   (`agent/background_review.py`) title·compression 도 보조 클라이언트라 rollout 에 없다.
//!   app-server 세션 표시는 폴링 시점의 한 번 확인으로는 부족하다 — `codex_thread_id` 는 resume
//!   실패 때 지워졌다가 턴이 끝나야 다시 쓰이고, 첫 턴이 retire 되면 아예 안 쓰인다. 그래서
//!   (1) `codex_thread_id`, (2) 경로의 `api_mode='codex_app_server'`, (3) `prompt_cache_clock`
//!   의 `reason='codex_app_server'`(토큰과 같은 쓰기로 저장됨) 중 하나라도 보이면 그 세션 id 를
//!   로컬 `hermes_codex_sessions` 에 영구 기록하고 이후 폴링에서도 계속 뺀다.
//!   남는 한계: 표시가 하나도 보이기 전에 폴링된 본 루프 증가분은 이미 Hermes 쪽에 들어가 있다
//!   (캐시 토큰 0 인 첫 턴이 retire 된 경우 등). 되돌리지는 않는다.
//!
//! 캐시 쓰기 TTL: Claude 구독 풀(`claude-subscription*`) 본 루프는 `claude -p` 기본값인 1h 캐시로
//! 쓴다. `directsdk.py` 는 위임 자식(`hermes_cache_ttl=='5m'`)에만 `CLAUDE_CODE_PROMPT_CACHE_TTL=5m`
//! 을 준다. 2026-12-01 state.db 실측: `cost_source='provider_cost_api'` 금액이 캐시 쓰기를 입력 2배
//! (1h)로 계산할 때만 정확히 맞고(예: sonnet 356/8/0/16285 → $0.065932), 세션
//! `prompt_cache_clock.tier` 도 '1h'(confidence 'proven')였다. 그래서 이 풀은 `cache_write_1h` 로
//! 저장하고, 세션 clock tier 가 '5m' 이면 5m 로 둔다. 그 밖의 provider 는 TTL 을 모르므로
//! Codex 와 같은 관례(5m, 1.25x)로 둔다. clock 은 세션의 최근 값 하나뿐이라 한 세션 안에서
//! TTL 이 바뀌면 전부 마지막 값으로 계산된다(한계).
//!
//! 시각: 증가분은 그 버킷의 Hermes `last_seen`(마지막 호출 시각) 하나로 찍힌다. 첫 폴링의 기존
//! 누적분뿐 아니라, 앱이 꺼져 있던 동안 쌓인 증가분도 전부 마지막 호출 날짜로 몰린다(일·시간별
//! 차트와 Supabase 일·시간 집계에서 날짜가 옮겨질 수 있다). Hermes 가 호출별 시각을 남기지 않아
//! 정확히 나눌 방법이 없다. 중복은 아니다.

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

/// 읽을 Hermes DB 하나. `scope` 는 기준점 키·message_id 앞에 붙는 구분자다.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StateDb {
    pub scope: String,
    pub path: PathBuf,
}

/// 읽을 Hermes state.db 목록.
///
/// Hermes 는 프로필(`hermes -p <name>`, `HERMES_HOME=~/.hermes/profiles/<name>`)마다
/// `~/.hermes/profiles/<name>/state.db` 를 따로 쓴다. 기본 DB 만 읽으면 프로필로 쓴 사용량이
/// 통째로 빠진다(2026-12-03 실측: omh-tui 프로필 1,218만 토큰 누락).
/// - 기본 `~/.hermes/state.db`: scope "" — v0.9.12 부터 쌓인 기준점 키를 그대로 써서 다시 세지 않는다.
/// - `~/.hermes/profiles/<name>/state.db`: scope `profile:<name>`.
/// - `hermes_home`(HERMES_HOME)이 위 두 곳 밖이면 scope `home:<경로>`.
///
/// 같은 파일(심볼릭 링크 포함)은 한 번만 읽는다. 없는 파일은 넣지 않는다.
pub fn state_dbs(home: &Path, hermes_home: Option<&Path>) -> Vec<StateDb> {
    let root = home.join(".hermes");
    let mut candidates = vec![StateDb {
        scope: String::new(),
        path: state_db_path(home),
    }];
    if let Ok(entries) = std::fs::read_dir(root.join("profiles")) {
        let mut profiles: Vec<(String, PathBuf)> = entries
            .filter_map(Result::ok)
            .filter_map(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                let path = entry.path().join("state.db");
                path.is_file().then_some((name, path))
            })
            .collect();
        profiles.sort();
        candidates.extend(profiles.into_iter().map(|(name, path)| StateDb {
            scope: format!("profile:{name}"),
            path,
        }));
    }
    if let Some(custom) = hermes_home {
        candidates.push(StateDb {
            scope: format!("home:{}", custom.display()),
            path: custom.join("state.db"),
        });
    }

    let mut seen = HashSet::new();
    candidates
        .into_iter()
        .filter(|db| db.path.is_file())
        .filter(|db| {
            seen.insert(std::fs::canonicalize(&db.path).unwrap_or_else(|_| db.path.clone()))
        })
        .collect()
}

/// 기준점·message_id 키. 기본 DB(scope "")는 v0.9.12 와 같은 키를 쓴다.
fn scoped_key(scope: &str, key: String) -> String {
    if scope.is_empty() {
        key
    } else {
        format!("{scope}|{key}")
    }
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

/// (Hermes 세션, 모델, billing_provider, 본 루프/보조) 하나의 누적 카운터.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Bucket {
    pub session_id: String,
    pub model: String,
    pub billing_provider: String,
    /// 보조 호출(task != '') 합계인지. app-server 세션에서 본 루프만 빼려고 나눈다.
    pub aux: bool,
    /// 캐시 쓰기를 1h(입력 2배) 요율로 저장할지 (헤더 주석 "캐시 쓰기 TTL").
    pub cache_write_1h: bool,
    pub ts_ms: i64,
    pub totals: Counters,
}

impl Bucket {
    fn key(&self) -> String {
        format!(
            "{}:{}:{}:{}",
            self.session_id,
            self.model,
            self.billing_provider,
            if self.aux { "aux" } else { "main" }
        )
    }
}

/// 한 번 읽은 결과: 버킷과, 이번에 app-server 로 보인 세션 id(로컬에 영구 기록할 것).
#[derive(Debug, Default)]
pub(crate) struct ReadResult {
    pub buckets: Vec<Bucket>,
    pub codex_sessions: Vec<String>,
}

struct SessionRow {
    id: String,
    model: Option<String>,
    billing_provider: String,
    started_at: f64,
    activity_at: f64,
    totals: Counters,
    via_codex_app_server: bool,
    cache_tier_5m: bool,
}

struct ModelUsageRow {
    session_id: String,
    model: String,
    billing_provider: String,
    aux: bool,
    last_seen: Option<f64>,
    totals: Counters,
}

/// Claude 구독 풀 본 루프는 1h 캐시로 쓴다. 세션 clock 이 5m 를 보이면(위임 자식) 5m.
fn writes_1h_cache(billing_provider: &str, session_tier_5m: bool) -> bool {
    billing_provider.starts_with("claude-subscription") && !session_tier_5m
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

fn has_column(conn: &Connection, table: &str, column: &str) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)",
        params![table, column],
        |r| r.get(0),
    )
}

/// state.db 를 읽기 전용으로 열어 보존 컷오프 이후 활동한 세션의 누적 카운터를 읽는다.
/// 두 표를 한 읽기 트랜잭션(같은 스냅샷)에서 읽고 바로 닫는다.
/// `known_codex` 는 이전 폴링까지 app-server 로 기록된 세션 id (헤더 주석 참고).
pub(crate) fn read_buckets(
    path: &Path,
    cutoff_secs: f64,
    known_codex: &HashSet<String>,
) -> rusqlite::Result<ReadResult> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(READ_BUSY_TIMEOUT)?;
    let tx = conn.unchecked_transaction()?;

    // 옛 Hermes DB 에는 없는 컬럼이 있어 있을 때만 읽는다.
    let model_config = if has_column(&tx, "sessions", "model_config")? {
        "CASE WHEN json_valid(s.model_config) THEN s.model_config END"
    } else {
        "NULL"
    };
    let cache_clock = if has_column(&tx, "sessions", "prompt_cache_clock")? {
        "CASE WHEN json_valid(s.prompt_cache_clock) THEN s.prompt_cache_clock END"
    } else {
        "NULL"
    };
    let billing_provider = if has_column(&tx, "sessions", "billing_provider")? {
        "COALESCE(s.billing_provider, '')"
    } else {
        "''"
    };

    let active =
        "(COALESCE(s.last_activity_at, s.ended_at, s.started_at) >= ?1 OR s.started_at >= ?1)";
    let sessions: Vec<SessionRow> = {
        let mut stmt = tx.prepare(&format!(
            "SELECT s.id, s.model, {billing_provider}, s.started_at,
                    COALESCE(s.last_activity_at, s.ended_at, s.started_at),
                    COALESCE(s.input_tokens, 0), COALESCE(s.output_tokens, 0),
                    COALESCE(s.cache_read_tokens, 0), COALESCE(s.cache_write_tokens, 0),
                    COALESCE(s.api_call_count, 0),
                    COALESCE(json_type({model_config}, '$.codex_thread_id') IS NOT NULL
                             OR json_extract({model_config}, '$.api_mode') = 'codex_app_server'
                             OR json_extract({model_config}, '$.gateway_runtime.api_mode') = 'codex_app_server'
                             OR json_extract({cache_clock}, '$.reason') = 'codex_app_server', 0),
                    COALESCE(json_extract({cache_clock}, '$.tier') = '5m', 0)
             FROM sessions s
             WHERE {active}"
        ))?;
        let rows = stmt.query_map(params![cutoff_secs], |r| {
            Ok(SessionRow {
                id: r.get(0)?,
                model: r.get(1)?,
                billing_provider: r.get(2)?,
                started_at: r.get(3)?,
                activity_at: r.get(4)?,
                totals: Counters {
                    input: r.get(5)?,
                    output: r.get(6)?,
                    cache_read: r.get(7)?,
                    cache_write: r.get(8)?,
                    api_calls: r.get(9)?,
                },
                via_codex_app_server: r.get(10)?,
                cache_tier_5m: r.get(11)?,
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
            "SELECT u.session_id, u.model, u.billing_provider, u.task != '' AS aux,
                    MAX(u.last_seen),
                    SUM(u.input_tokens), SUM(u.output_tokens),
                    SUM(u.cache_read_tokens), SUM(u.cache_write_tokens),
                    SUM(u.api_call_count)
             FROM session_model_usage u
             JOIN sessions s ON s.id = u.session_id
             WHERE {active}
             GROUP BY u.session_id, u.model, u.billing_provider, aux"
        ))?;
        let rows = stmt.query_map(params![cutoff_secs], |r| {
            Ok(ModelUsageRow {
                session_id: r.get(0)?,
                model: r.get(1)?,
                billing_provider: r.get(2)?,
                aux: r.get(3)?,
                last_seen: r.get(4)?,
                totals: Counters {
                    input: r.get(5)?,
                    output: r.get(6)?,
                    cache_read: r.get(7)?,
                    cache_write: r.get(8)?,
                    api_calls: r.get(9)?,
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

    Ok(build_buckets(sessions, usage, known_codex))
}

fn build_buckets(
    sessions: Vec<SessionRow>,
    usage: Vec<ModelUsageRow>,
    known_codex: &HashSet<String>,
) -> ReadResult {
    let mut usage_by_session: HashMap<String, Vec<ModelUsageRow>> = HashMap::new();
    for row in usage {
        usage_by_session
            .entry(row.session_id.clone())
            .or_default()
            .push(row);
    }

    let mut result = ReadResult::default();
    for session in sessions {
        let app_server = session.via_codex_app_server || known_codex.contains(&session.id);
        if app_server {
            if session.via_codex_app_server && !known_codex.contains(&session.id) {
                result.codex_sessions.push(session.id.clone());
            }
            log_once(format!("app-server:{}", session.id), || {
                format!(
                    "session {} ran through codex app-server; its main-loop tokens are collected from Codex rollouts, only auxiliary calls are counted here",
                    session.id
                )
            });
        }
        let rows = usage_by_session.remove(&session.id).unwrap_or_default();
        if rows.is_empty() {
            // 구버전 DB: sessions 카운터는 본 루프 합계다. app-server 세션이면 전부 rollout 쪽.
            if session.totals.tokens() > 0 && !app_server {
                let model = session
                    .model
                    .filter(|m| !m.trim().is_empty())
                    .unwrap_or_else(|| "unknown".to_owned());
                result.buckets.push(Bucket {
                    session_id: session.id,
                    model,
                    cache_write_1h: writes_1h_cache(
                        &session.billing_provider,
                        session.cache_tier_5m,
                    ),
                    billing_provider: session.billing_provider,
                    aux: false,
                    ts_ms: secs_to_ms(session.activity_at.max(session.started_at)),
                    totals: session.totals,
                });
            }
            continue;
        }

        // sessions 카운터는 본 루프 호출만 더한다(보조 호출은 session_model_usage 에만 있다).
        let mut main_sum = Counters::default();
        for row in rows.iter().filter(|row| !row.aux) {
            main_sum.add(&row.totals);
        }
        if session.totals.exceeds_tokens(&main_sum) {
            // session_model_usage 를 거치지 않는 쓰기 경로가 생겼다는 신호. 두 표를 더하면 중복이
            // 될 수 있어 정본(session_model_usage)만 센다.
            log_once(format!("residual:{}", session.id), || {
                format!(
                    "session {} counters exceed session_model_usage ({:?} > {:?}); counting session_model_usage only",
                    session.id, session.totals, main_sum
                )
            });
        }
        for row in rows {
            if app_server && !row.aux {
                continue;
            }
            let seen = row.last_seen.unwrap_or(session.activity_at);
            result.buckets.push(Bucket {
                session_id: session.id.clone(),
                model: row.model,
                cache_write_1h: writes_1h_cache(&row.billing_provider, session.cache_tier_5m),
                billing_provider: row.billing_provider,
                aux: row.aux,
                ts_ms: secs_to_ms(seen.max(session.started_at)),
                totals: row.totals,
            });
        }
    }
    result
}

/// 누적 증가분을 API 호출 수만큼 나눈 행으로 만든다. 요청 단위 행이어야
/// `calc_cost_usd` 의 272K 초과(long context) 요율이 여러 호출의 합에 잘못 걸리지 않고,
/// 나중에 recalc 가 저장된 행으로 다시 계산해도 같은 값이 나온다.
/// 호출별 실제 크기는 모르므로 평균으로 나눈다(한계: 큰 요청 하나가 평균에 묻힐 수 있다).
fn split_events(
    bucket: &Bucket,
    scope: &str,
    baseline: &Counters,
    delta: &Counters,
) -> Vec<UsageEvent> {
    let parts = delta.api_calls.clamp(1, delta.tokens().max(1));
    let model = resolve_model(&bucket.model);
    if !crate::pricing::has_price(&model) {
        log_once(format!("unpriced:{model}"), || {
            format!("no price for model {model:?}; stored with cost 0 until pricing.json covers it")
        });
    }
    let message_id = format!("hermes:{}", scoped_key(scope, bucket.key()));
    // request_id 는 (기준점 → 새 누적값) 구간이다. 카운터가 줄었다가 예전 누적값으로 다시
    // 자라도 구간이 달라 INSERT OR IGNORE 에 조용히 버려지지 않는다.
    let snap = |t: &Counters| {
        format!(
            "{}:{}:{}:{}:{}",
            t.input, t.output, t.cache_read, t.cache_write, t.api_calls
        )
    };
    let span = format!("{}->{}", snap(baseline), snap(&bucket.totals));
    (0..parts)
        .map(|i| {
            let share = |total: i64| total / parts + i64::from(i < total % parts);
            let (input, output, cache_read, cache_write) = (
                share(delta.input),
                share(delta.output),
                share(delta.cache_read),
                share(delta.cache_write),
            );
            // 1h 이면 cache_write_1h 에 담는다. 5m/1h 를 둘 다 0 으로 두면 calc_cost_usd 호출과
            // db::recalc_cost_events 가 모두 5m(1.25x)로 계산한다(Codex 와 같은 관례).
            let (cost_5m, cost_1h) = if bucket.cache_write_1h {
                (0, cache_write)
            } else {
                (cache_write, 0)
            };
            UsageEvent {
                id: None,
                source: SOURCE.to_owned(),
                model: Some(model.clone()),
                ts: bucket.ts_ms,
                input_tokens: Some(input),
                output_tokens: Some(output),
                cache_read: Some(cache_read),
                cache_write: Some(cache_write),
                cache_write_5m: Some(0),
                cache_write_1h: Some(cost_1h),
                cost_usd: Some(crate::pricing::calc_cost_usd(
                    &model, input, output, cache_read, cost_5m, cost_1h,
                )),
                project: None,
                session_id: Some(bucket.session_id.clone()),
                message_id: Some(message_id.clone()),
                request_id: Some(format!("{span}#{i}")),
            }
        })
        .collect()
}

/// 이전 폴링까지 codex app-server 로 기록된 Hermes 세션 id.
pub(crate) fn load_codex_sessions(conn: &Connection) -> rusqlite::Result<HashSet<String>> {
    let mut stmt = conn.prepare("SELECT session_id FROM hermes_codex_sessions")?;
    let rows = stmt.query_map([], |r| r.get(0))?;
    rows.collect()
}

/// 버킷별 기준점과 비교해 증가분만 `usage_events` 에 넣고 기준점을 갱신한다.
/// 같은 누적값으로 다시 불러도 아무것도 넣지 않는다(멱등). 실제로 넣은 행 수를 돌려준다.
/// 새로 보인 app-server 세션 id 도 같은 트랜잭션에서 영구 기록한다.
#[cfg(test)]
pub(crate) fn persist_buckets(
    conn: &Connection,
    read: &ReadResult,
    cutoff_ms: i64,
) -> rusqlite::Result<usize> {
    persist_buckets_scoped(conn, read, cutoff_ms, "")
}

/// `persist_buckets` 와 같고, 기준점 키·message_id 를 `scope` 로 구분한다(프로필 DB).
pub(crate) fn persist_buckets_scoped(
    conn: &Connection,
    read: &ReadResult,
    cutoff_ms: i64,
    scope: &str,
) -> rusqlite::Result<usize> {
    let tx = conn.unchecked_transaction()?;
    for session_id in &read.codex_sessions {
        tx.execute(
            "INSERT OR IGNORE INTO hermes_codex_sessions (session_id) VALUES (?1)",
            params![session_id],
        )?;
    }
    let mut inserted = 0usize;
    for bucket in &read.buckets {
        let key = scoped_key(scope, bucket.key());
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
            for event in split_events(bucket, scope, &baseline, &delta) {
                crate::db::insert_usage_event(&tx, &event)?;
                // source 가 hermes 라 insert_usage_event 는 INSERT 하나만 실행한다.
                if tx.changes() > 0 {
                    inserted += 1;
                } else {
                    log_once(format!("dup:{key}"), || {
                        format!("delta rows for {key} already stored; skipped")
                    });
                }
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
    poll_scoped(hermes_db, "", conn, cutoff_ms)
}

/// `state_dbs` 가 고른 DB 하나를 폴링한다.
pub fn poll_db(db: &StateDb, conn: &Connection, cutoff_ms: i64) -> Result<usize, String> {
    poll_scoped(&db.path, &db.scope, conn, cutoff_ms)
}

fn poll_scoped(
    hermes_db: &Path,
    scope: &str,
    conn: &Connection,
    cutoff_ms: i64,
) -> Result<usize, String> {
    if !hermes_db.exists() {
        return Ok(0);
    }
    let known_codex =
        load_codex_sessions(conn).map_err(|e| format!("load codex sessions failed: {e}"))?;
    let read = read_buckets(hermes_db, cutoff_ms as f64 / 1000.0, &known_codex)
        .map_err(|e| format!("read {} failed: {e}", hermes_db.display()))?;
    persist_buckets_scoped(conn, &read, cutoff_ms, scope)
        .map_err(|e| format!("persist failed: {e}"))
}

#[cfg(test)]
mod tests;
