use super::{persist_buckets, poll_once, read_buckets, resolve_model, SOURCE};
use rusqlite::{params, Connection};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// 2026-12-01 실측 행과 같은 시간대(초). 보존 컷오프보다 충분히 뒤.
const T0: f64 = 1_796_092_323.0;

fn temp_dir(name: &str) -> PathBuf {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock after epoch")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("hermes-{name}-{}-{nonce}", std::process::id()));
    fs::create_dir_all(&dir).expect("create fixture directory");
    dir
}

/// Hermes state.db 의 수집에 쓰는 컬럼만 가진 축소 스키마 (WAL, Hermes 와 같은 모드).
fn create_hermes_db(path: &Path) -> Connection {
    let conn = Connection::open(path).expect("open hermes fixture");
    conn.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE sessions (
             id TEXT PRIMARY KEY, source TEXT NOT NULL, model TEXT, model_config TEXT,
             parent_session_id TEXT, started_at REAL NOT NULL, ended_at REAL,
             input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
             cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0,
             reasoning_tokens INTEGER DEFAULT 0, billing_provider TEXT,
             last_activity_at REAL, api_call_count INTEGER DEFAULT 0, prompt_cache_clock TEXT
         );
         CREATE TABLE session_model_usage (
             session_id TEXT NOT NULL, model TEXT NOT NULL,
             billing_provider TEXT NOT NULL DEFAULT '', billing_base_url TEXT NOT NULL DEFAULT '',
             billing_mode TEXT NOT NULL DEFAULT '', task TEXT NOT NULL DEFAULT '',
             api_call_count INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
             output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
             cache_write_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0,
             first_seen REAL, last_seen REAL,
             PRIMARY KEY (session_id, model, billing_provider, billing_base_url, billing_mode, task)
         );",
    )
    .expect("create hermes schema");
    conn
}

struct Usage<'a> {
    session: &'a str,
    model: &'a str,
    provider: &'a str,
    task: &'a str,
    calls: i64,
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
    reasoning: i64,
    last_seen: f64,
}

/// Hermes `update_token_counts` 처럼 sessions 카운터와 session_model_usage 를 같이 올린다.
/// `task` 가 보조 호출이면 `record_auxiliary_usage` 처럼 session_model_usage 만 올린다.
fn record(conn: &Connection, u: &Usage, aux: bool) {
    conn.execute(
        "INSERT INTO session_model_usage
            (session_id, model, task, api_call_count, input_tokens, output_tokens,
             cache_read_tokens, cache_write_tokens, reasoning_tokens, first_seen, last_seen,
             billing_provider)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?11)
         ON CONFLICT(session_id, model, billing_provider, billing_base_url, billing_mode, task)
         DO UPDATE SET api_call_count = api_call_count + excluded.api_call_count,
                       input_tokens = input_tokens + excluded.input_tokens,
                       output_tokens = output_tokens + excluded.output_tokens,
                       cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
                       cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
                       reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
                       last_seen = excluded.last_seen",
        params![
            u.session,
            u.model,
            u.task,
            u.calls,
            u.input,
            u.output,
            u.cache_read,
            u.cache_write,
            u.reasoning,
            u.last_seen,
            u.provider
        ],
    )
    .expect("record model usage");
    if !aux {
        conn.execute(
            "UPDATE sessions SET input_tokens = input_tokens + ?2, output_tokens = output_tokens + ?3,
                    cache_read_tokens = cache_read_tokens + ?4, cache_write_tokens = cache_write_tokens + ?5,
                    reasoning_tokens = reasoning_tokens + ?6, api_call_count = api_call_count + ?7,
                    last_activity_at = ?8
             WHERE id = ?1",
            params![
                u.session, u.input, u.output, u.cache_read, u.cache_write, u.reasoning, u.calls,
                u.last_seen
            ],
        )
        .expect("update session counters");
    }
}

fn add_session(
    conn: &Connection,
    id: &str,
    model: &str,
    parent: Option<&str>,
    model_config: Option<&str>,
) {
    conn.execute(
        "INSERT INTO sessions (id, source, model, parent_session_id, model_config, started_at)
         VALUES (?1, 'oneshot', ?2, ?3, ?4, ?5)",
        params![id, model, parent, model_config, T0],
    )
    .expect("insert session");
}

fn local_db() -> Connection {
    let conn = Connection::open_in_memory().expect("local db");
    crate::db::migrate(&conn).expect("migrate local db");
    conn
}

fn totals(conn: &Connection) -> (i64, i64, i64, i64, i64, f64) {
    conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0),
                COALESCE(SUM(cache_read),0), COALESCE(SUM(cache_write),0), COALESCE(SUM(cost_usd),0)
         FROM usage_events WHERE source = 'hermes'",
        [],
        |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
            ))
        },
    )
    .expect("sum hermes events")
}

#[test]
fn resolve_model_maps_claude_aliases_to_priced_ids() {
    assert_eq!(resolve_model("opus"), "claude-opus-5-5");
    assert_eq!(resolve_model("sonnet"), "claude-sonnet-5-5");
    assert_eq!(resolve_model("haiku"), "claude-haiku-5-5");
    assert_eq!(resolve_model("fable"), "claude-fable-5-2");
    assert_eq!(resolve_model("opus[1m]"), "claude-opus-5-5");
    assert_eq!(resolve_model("sonnet-5.5"), "claude-sonnet-5-5");
    assert_eq!(
        resolve_model("anthropic/claude-sonnet-5"),
        "claude-sonnet-5"
    );
    assert_eq!(resolve_model("gpt-6.2-astra"), "gpt-6.2-astra");
    assert_eq!(resolve_model(""), "unknown");
    // 별칭이 풀린 id 는 모두 단가표에 걸려야 한다 (Hermes 구독 풀 세션이 $0 으로 적재되지 않게).
    for alias in ["opus", "sonnet", "haiku", "fable", "gpt-6.2-astra"] {
        let model = resolve_model(alias);
        assert!(
            crate::pricing::has_price(&model),
            "{alias} -> {model} has no price"
        );
        assert!(crate::pricing::calc_cost_usd(&model, 1_000, 1_000, 0, 0, 0) > 0.0);
    }
    // 별칭이 어느 단가에 걸리는지 고정한다 (claude-api 단가표 2026-11-03 + state.db 실측 대조).
    // (입력 1M, 출력 1M, 캐시 읽기 1M, 1h 캐시 쓰기 1M) 각각의 USD.
    let rate = |alias: &str| {
        let m = resolve_model(alias);
        let c = |i, o, r, w1h| crate::pricing::calc_cost_usd(&m, i, o, r, 0, w1h);
        (
            c(1_000_000, 0, 0, 0),
            c(0, 1_000_000, 0, 0),
            c(0, 0, 1_000_000, 0),
            c(0, 0, 0, 1_000_000),
        )
    };
    let close = |got: (f64, f64, f64, f64), want: (f64, f64, f64, f64), alias: &str| {
        let pairs = [
            (got.0, want.0),
            (got.1, want.1),
            (got.2, want.2),
            (got.3, want.3),
        ];
        assert!(
            pairs.iter().all(|(g, w)| (g - w).abs() < 1e-9),
            "{alias}: got {got:?}, want {want:?}"
        );
    };
    close(rate("opus"), (4.0, 20.0, 0.20, 8.0), "opus");
    close(rate("sonnet"), (2.0, 10.0, 0.10, 4.0), "sonnet");
    close(rate("fable"), (8.0, 40.0, 0.20, 16.0), "fable");
    // Haiku 5.5 는 요청 입력 100K 이하 $0.10/$0.50, 초과 $0.50/$2.50.
    let haiku = resolve_model("haiku");
    let small = crate::pricing::calc_cost_usd(&haiku, 100_000, 100_000, 0, 0, 0);
    assert!((small - (0.01 + 0.05)).abs() < 1e-9, "haiku small={small}");
    let large = crate::pricing::calc_cost_usd(&haiku, 100_001, 0, 0, 0, 0);
    assert!(
        (large - 100_001.0 * 0.50 / 1e6).abs() < 1e-9,
        "haiku large={large}"
    );
}

// Hermes 가 5.6 을 전체 ID·provider 접두어·점 표기로 남겨도 5.6 단가에 걸려야 한다.
// 짧은 별칭(opus/sonnet)은 5.5 로 고정한다 — Hermes 기본값이 바뀌기 전까지 바꾸지 않는다.
#[test]
fn resolve_model_keeps_5_6_ids_priced_at_5_6_rates() {
    for (raw, want) in [
        ("claude-opus-5-6", "claude-opus-5-6"),
        ("anthropic/claude-opus-5-6", "claude-opus-5-6"),
        ("claude-opus-5-6[1m]", "claude-opus-5-6"),
        ("opus-5.6", "claude-opus-5-6"),
        ("claude-sonnet-5-6", "claude-sonnet-5-6"),
        ("anthropic/claude-sonnet-5-6", "claude-sonnet-5-6"),
        ("sonnet-5.6", "claude-sonnet-5-6"),
    ] {
        assert_eq!(resolve_model(raw), want, "{raw}");
    }
    let rates = |raw: &str| {
        let m = resolve_model(raw);
        let c = |i, o, r| crate::pricing::calc_cost_usd(&m, i, o, r, 0, 0);
        (c(1_000_000, 0, 0), c(0, 1_000_000, 0), c(0, 0, 1_000_000))
    };
    for (raw, want) in [
        ("anthropic/claude-opus-5-6", (4.0, 20.0, 0.20)),
        ("sonnet-5.6", (2.0, 10.0, 0.10)),
    ] {
        let got = rates(raw);
        assert!(
            (got.0 - want.0).abs() < 1e-9
                && (got.1 - want.1).abs() < 1e-9
                && (got.2 - want.2).abs() < 1e-9,
            "{raw}: got {got:?}, want {want:?}"
        );
    }
    assert_eq!(resolve_model("opus"), "claude-opus-5-5");
    assert_eq!(resolve_model("sonnet"), "claude-sonnet-5-5");
}

#[test]
fn poll_maps_rows_and_repeated_polls_never_double_count() {
    let dir = temp_dir("idempotent");
    let path = dir.join("state.db");
    let hermes = create_hermes_db(&path);
    add_session(&hermes, "s-opus", "opus", None, None);
    record(
        &hermes,
        &Usage {
            session: "s-opus",
            model: "opus",
            provider: "",
            task: "",
            calls: 3,
            input: 356,
            output: 311,
            cache_read: 45_878,
            cache_write: 8_486,
            reasoning: 106,
            last_seen: T0 + 10.0,
        },
        false,
    );
    let local = local_db();

    let first = poll_once(&path, &local, 0).expect("first poll");
    assert_eq!(first, 3, "API 호출 3건 → 행 3개");
    let (rows, input, output, cache_read, cache_write, cost) = totals(&local);
    assert_eq!(
        (rows, input, output, cache_read, cache_write),
        (3, 356, 311, 45_878, 8_486)
    );
    // 별칭은 저장 시점에 풀리고 비용은 0 이 아니다.
    let model: String = local
        .query_row(
            "SELECT DISTINCT model FROM usage_events WHERE source = 'hermes'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(model, "claude-opus-5-5");
    assert!(cost > 0.0, "opus cost must not be zero");
    let session: String = local
        .query_row("SELECT DISTINCT session_id FROM usage_events", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(session, "s-opus");
    let ts: i64 = local
        .query_row("SELECT MIN(ts) FROM usage_events", [], |r| r.get(0))
        .unwrap();
    assert_eq!(
        ts,
        ((T0 + 10.0) * 1000.0) as i64,
        "ts 는 Hermes last_seen, 폴링 시각이 아님"
    );

    // 같은 누적값으로 다시 폴링해도 아무것도 늘지 않는다.
    assert_eq!(poll_once(&path, &local, 0).expect("second poll"), 0);
    assert_eq!(totals(&local).0, 3);

    // 세션이 진행돼 누적값이 늘면 증가분만 들어간다.
    record(
        &hermes,
        &Usage {
            session: "s-opus",
            model: "opus",
            provider: "",
            task: "",
            calls: 1,
            input: 8,
            output: 100,
            cache_read: 1_000,
            cache_write: 0,
            reasoning: 0,
            last_seen: T0 + 70.0,
        },
        false,
    );
    assert_eq!(poll_once(&path, &local, 0).expect("third poll"), 1);
    let (rows, input, output, cache_read, cache_write, _) = totals(&local);
    assert_eq!(
        (rows, input, output, cache_read, cache_write),
        (4, 364, 411, 46_878, 8_486)
    );
    assert_eq!(poll_once(&path, &local, 0).expect("fourth poll"), 0);

    drop(hermes);
    fs::remove_dir_all(&dir).expect("remove fixture directory");
}

#[test]
fn children_aux_and_legacy_rows_are_counted_once_and_app_server_sessions_skipped() {
    let dir = temp_dir("lineage");
    let path = dir.join("state.db");
    let hermes = create_hermes_db(&path);
    // 부모와 위임 자식: 자식 토큰은 자식 행에만 있다 (Hermes 는 부모로 합산하지 않는다).
    add_session(&hermes, "parent", "gpt-6.2-astra", None, None);
    add_session(
        &hermes,
        "child",
        "sonnet",
        Some("parent"),
        Some(r#"{"_delegate_from":"parent"}"#),
    );
    record(
        &hermes,
        &Usage {
            session: "parent",
            model: "gpt-6.2-astra",
            provider: "",
            task: "",
            calls: 1,
            input: 1_000,
            output: 10,
            cache_read: 0,
            cache_write: 0,
            reasoning: 5,
            last_seen: T0 + 1.0,
        },
        false,
    );
    record(
        &hermes,
        &Usage {
            session: "child",
            model: "sonnet",
            provider: "",
            task: "",
            calls: 1,
            input: 200,
            output: 20,
            cache_read: 0,
            cache_write: 0,
            reasoning: 0,
            last_seen: T0 + 2.0,
        },
        false,
    );
    // 보조 호출(title 생성)은 session_model_usage 에만 있다 → 그것도 센다.
    record(
        &hermes,
        &Usage {
            session: "parent",
            model: "gpt-6.2-astra",
            provider: "",
            task: "title_generation",
            calls: 1,
            input: 50,
            output: 5,
            cache_read: 0,
            cache_write: 0,
            reasoning: 0,
            last_seen: T0 + 3.0,
        },
        true,
    );
    // session_model_usage 가 없는 옛 세션은 sessions 카운터로 센다.
    add_session(&hermes, "legacy", "gpt-5.4", None, None);
    hermes
        .execute(
            "UPDATE sessions SET input_tokens = 9013, output_tokens = 33, api_call_count = 1 WHERE id = 'legacy'",
            [],
        )
        .unwrap();
    // codex app-server 런타임 세션은 Codex rollout 으로 이미 수집되므로 제외한다.
    add_session(
        &hermes,
        "app-server",
        "gpt-6.2-astra",
        None,
        Some(r#"{"codex_thread_id":"thr_1"}"#),
    );
    record(
        &hermes,
        &Usage {
            session: "app-server",
            model: "gpt-6.2-astra",
            provider: "",
            task: "",
            calls: 1,
            input: 777_777,
            output: 1,
            cache_read: 0,
            cache_write: 0,
            reasoning: 0,
            last_seen: T0 + 4.0,
        },
        false,
    );
    let local = local_db();

    poll_once(&path, &local, 0).expect("poll");

    let (_, input, output, _, _, _) = totals(&local);
    assert_eq!(
        input,
        1_000 + 200 + 50 + 9_013,
        "부모·자식·보조·레거시 각 한 번, app-server 제외"
    );
    assert_eq!(
        output,
        10 + 20 + 5 + 33,
        "reasoning 은 output 에 이미 포함되어 더하지 않는다"
    );
    let per_session: Vec<(String, i64)> = local
        .prepare("SELECT session_id, SUM(input_tokens) FROM usage_events GROUP BY session_id ORDER BY session_id")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(
        per_session,
        vec![
            ("child".into(), 200),
            ("legacy".into(), 9_013),
            ("parent".into(), 1_050)
        ]
    );

    drop(hermes);
    fs::remove_dir_all(&dir).expect("remove fixture directory");
}

#[test]
fn baseline_survives_retention_purge_and_old_activity_is_not_inserted() {
    let dir = temp_dir("retention");
    let path = dir.join("state.db");
    let hermes = create_hermes_db(&path);
    add_session(&hermes, "old", "opus", None, None);
    record(
        &hermes,
        &Usage {
            session: "old",
            model: "opus",
            provider: "",
            task: "",
            calls: 1,
            input: 100,
            output: 1,
            cache_read: 0,
            cache_write: 0,
            reasoning: 0,
            last_seen: T0,
        },
        false,
    );
    let local = local_db();
    let after_t0 = ((T0 + 1.0) * 1000.0) as i64;

    // 컷오프 이전 활동은 넣지 않지만 기준점은 옮긴다.
    let read = read_buckets(&path, 0.0, &HashSet::new()).expect("read");
    assert_eq!(
        persist_buckets(&local, &read, after_t0).expect("persist"),
        0
    );
    assert_eq!(totals(&local).0, 0);

    // 이후 활동분만 들어가고, usage_events 가 purge 돼도 기준점 덕분에 다시 들어가지 않는다.
    record(
        &hermes,
        &Usage {
            session: "old",
            model: "opus",
            provider: "",
            task: "",
            calls: 1,
            input: 40,
            output: 2,
            cache_read: 0,
            cache_write: 0,
            reasoning: 0,
            last_seen: T0 + 100.0,
        },
        false,
    );
    assert_eq!(poll_once(&path, &local, after_t0).expect("poll"), 1);
    assert_eq!(totals(&local).1, 40);
    local.execute("DELETE FROM usage_events", []).unwrap();
    assert_eq!(
        poll_once(&path, &local, after_t0).expect("poll after purge"),
        0
    );
    assert_eq!(totals(&local).0, 0);

    drop(hermes);
    fs::remove_dir_all(&dir).expect("remove fixture directory");
}

#[test]
fn delta_is_split_per_api_call_so_long_context_rate_is_not_misapplied() {
    let dir = temp_dir("split");
    let path = dir.join("state.db");
    let hermes = create_hermes_db(&path);
    add_session(&hermes, "astra", "gpt-6.2-astra", None, None);
    // 호출 3건이 각각 200K 입력: 합 600K 를 한 요청으로 보면 272K 초과 요율이 잘못 걸린다.
    record(
        &hermes,
        &Usage {
            session: "astra",
            model: "gpt-6.2-astra",
            provider: "",
            task: "",
            calls: 3,
            input: 600_000,
            output: 3_000,
            cache_read: 0,
            cache_write: 0,
            reasoning: 0,
            last_seen: T0,
        },
        false,
    );
    let local = local_db();

    assert_eq!(poll_once(&path, &local, 0).expect("poll"), 3);
    let (_, input, _, _, _, cost) = totals(&local);
    assert_eq!(input, 600_000);
    let per_call = crate::pricing::calc_cost_usd("gpt-6.2-astra", 200_000, 1_000, 0, 0, 0);
    assert!(
        (cost - 3.0 * per_call).abs() < 1e-9,
        "cost={cost} per_call={per_call}"
    );

    drop(hermes);
    fs::remove_dir_all(&dir).expect("remove fixture directory");
}

#[test]
fn read_only_poll_works_while_hermes_holds_a_write_transaction_and_without_wal_files() {
    let dir = temp_dir("readonly");
    let path = dir.join("state.db");
    {
        let hermes = create_hermes_db(&path);
        add_session(&hermes, "s", "sonnet", None, None);
        record(
            &hermes,
            &Usage {
                session: "s",
                model: "sonnet",
                provider: "",
                task: "",
                calls: 1,
                input: 356,
                output: 8,
                cache_read: 0,
                cache_write: 16_285,
                reasoning: 0,
                last_seen: T0,
            },
            false,
        );
    }
    // Hermes 가 꺼져 마지막 연결이 닫히면 -wal/-shm 이 지워진 WAL DB 가 남는다.
    assert!(!dir.join("state.db-wal").exists());
    let local = local_db();
    assert_eq!(
        poll_once(&path, &local, 0).expect("poll without wal files"),
        1
    );

    // Hermes 가 쓰기 트랜잭션을 잡고 있어도 읽기 전용 폴링은 막히지 않고, 쓰기도 막지 않는다.
    let hermes = Connection::open(&path).unwrap();
    hermes.execute_batch("BEGIN IMMEDIATE").unwrap();
    hermes
        .execute(
            "UPDATE sessions SET output_tokens = output_tokens + 1 WHERE id = 's'",
            [],
        )
        .unwrap();
    assert!(read_buckets(&path, 0.0, &HashSet::new()).is_ok());
    hermes.execute_batch("COMMIT").unwrap();
    drop(hermes);

    fs::remove_dir_all(&dir).expect("remove fixture directory");
}

#[test]
fn missing_state_db_is_not_an_error() {
    let dir = temp_dir("missing");
    let local = local_db();
    assert_eq!(poll_once(&dir.join("state.db"), &local, 0), Ok(0));
    assert_eq!(SOURCE, "hermes");
    fs::remove_dir_all(&dir).expect("remove fixture directory");
}

fn usage<'a>(session: &'a str, model: &'a str, provider: &'a str, task: &'a str) -> Usage<'a> {
    Usage {
        session,
        model,
        provider,
        task,
        calls: 1,
        input: 0,
        output: 0,
        cache_read: 0,
        cache_write: 0,
        reasoning: 0,
        last_seen: T0,
    }
}

fn sum_by(conn: &Connection, sql: &str) -> Vec<(String, i64)> {
    conn.prepare(sql)
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

const CLAUDE_POOL: &str = "claude-subscription-directsdk-experimental";

#[test]
fn claude_pool_cache_writes_are_1h_and_survive_recalc() {
    let dir = temp_dir("cache-ttl");
    let path = dir.join("state.db");
    let hermes = create_hermes_db(&path);
    // 2026-12-01 실측 행: Hermes provider_cost_api 금액 $0.065932 = 1h(입력 2배) 계산.
    add_session(&hermes, "pool", "sonnet", None, None);
    hermes
        .execute(
            "UPDATE sessions SET prompt_cache_clock = '{\"tier\":\"1h\"}' WHERE id = 'pool'",
            [],
        )
        .unwrap();
    record(
        &hermes,
        &Usage {
            input: 356,
            output: 8,
            cache_write: 16_285,
            ..usage("pool", "sonnet", CLAUDE_POOL, "")
        },
        false,
    );
    // 위임 자식: directsdk 가 5m TTL 을 주고 세션 clock 도 5m.
    add_session(&hermes, "child5m", "sonnet", Some("pool"), None);
    hermes
        .execute(
            "UPDATE sessions SET prompt_cache_clock = '{\"tier\":\"5m\"}' WHERE id = 'child5m'",
            [],
        )
        .unwrap();
    record(
        &hermes,
        &Usage {
            cache_write: 1_000_000,
            ..usage("child5m", "sonnet", CLAUDE_POOL, "")
        },
        false,
    );
    // codex-lb 등 다른 provider 는 TTL 을 모르니 5m 관례.
    add_session(&hermes, "lb", "gpt-6.2-astra", None, None);
    record(
        &hermes,
        &Usage {
            cache_write: 100_000,
            ..usage("lb", "gpt-6.2-astra", "custom", "")
        },
        false,
    );
    let local = local_db();
    poll_once(&path, &local, 0).expect("poll");

    let cost_of = |conn: &Connection, sid: &str| -> (f64, i64, i64) {
        conn.query_row(
            "SELECT SUM(cost_usd), SUM(cache_write_5m), SUM(cache_write_1h)
             FROM usage_events WHERE session_id = ?1",
            params![sid],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap()
    };
    let (pool, pool_5m, pool_1h) = cost_of(&local, "pool");
    assert!((pool - 0.065932).abs() < 1e-9, "pool cost={pool}");
    assert_eq!((pool_5m, pool_1h), (0, 16_285));
    let (child, _, child_1h) = cost_of(&local, "child5m");
    assert!((child - 2.0 * 1.25).abs() < 1e-9, "child cost={child}");
    assert_eq!(child_1h, 0);
    let (lb, _, lb_1h) = cost_of(&local, "lb");
    assert!((lb - 0.8 * 1.25).abs() < 1e-9, "lb cost={lb}");
    assert_eq!(lb_1h, 0);

    // 단가표 지문이 바뀐 첫 기동처럼 전 행을 재계산해도 값이 같다.
    let before: f64 = local
        .query_row("SELECT SUM(cost_usd) FROM usage_events", [], |r| r.get(0))
        .unwrap();
    local
        .execute(
            "DELETE FROM sync_state WHERE key = ?1",
            params![crate::db::PRICING_FINGERPRINT],
        )
        .unwrap();
    crate::db::migrate(&local).expect("migrate with recalc");
    let after: f64 = local
        .query_row("SELECT SUM(cost_usd) FROM usage_events", [], |r| r.get(0))
        .unwrap();
    assert!(
        (before - after).abs() < 1e-9,
        "before={before} after={after}"
    );

    drop(hermes);
    fs::remove_dir_all(&dir).expect("remove fixture directory");
}

#[test]
fn model_switch_residual_shrink_unknown_and_zero_call_rows() {
    let dir = temp_dir("edge");
    let path = dir.join("state.db");
    let hermes = create_hermes_db(&path);
    // (a) 세션 중 /model 전환: 모델별 버킷과 모델별 저장 모델.
    add_session(&hermes, "switch", "opus", None, None);
    record(
        &hermes,
        &Usage {
            input: 100,
            ..usage("switch", "opus", CLAUDE_POOL, "")
        },
        false,
    );
    record(
        &hermes,
        &Usage {
            input: 30,
            last_seen: T0 + 5.0,
            ..usage("switch", "sonnet", CLAUDE_POOL, "")
        },
        false,
    );
    // (b) sessions 카운터가 session_model_usage 합보다 크면 usage 합만 센다.
    add_session(&hermes, "residual", "gpt-6.2-astra", None, None);
    record(
        &hermes,
        &Usage {
            input: 500,
            ..usage("residual", "gpt-6.2-astra", "custom", "")
        },
        false,
    );
    hermes
        .execute(
            "UPDATE sessions SET input_tokens = input_tokens + 9999 WHERE id = 'residual'",
            [],
        )
        .unwrap();
    // (d) 단가표에 없는 모델: 비용 0, 모델 이름은 그대로 보인다.
    add_session(&hermes, "glm", "glm-4.6", None, None);
    record(
        &hermes,
        &Usage {
            input: 70,
            ..usage("glm", "glm-4.6", "zai", "")
        },
        false,
    );
    // (e) api_call_count 0 인데 토큰은 있는 행(실측 gpt-5.4|openai-codex): 정확히 한 행.
    add_session(&hermes, "zero", "gpt-5.4", None, None);
    record(
        &hermes,
        &Usage {
            calls: 0,
            input: 9_013,
            output: 33,
            ..usage("zero", "gpt-5.4", "openai-codex", "")
        },
        false,
    );
    let local = local_db();
    poll_once(&path, &local, 0).expect("poll");

    assert_eq!(
        sum_by(
            &local,
            "SELECT model, SUM(input_tokens) FROM usage_events
             WHERE session_id = 'switch' GROUP BY model ORDER BY model"
        ),
        vec![
            ("claude-opus-5-5".into(), 100),
            ("claude-sonnet-5-5".into(), 30)
        ]
    );
    assert_eq!(
        sum_by(
            &local,
            "SELECT session_id, SUM(input_tokens) FROM usage_events
             WHERE session_id = 'residual' GROUP BY session_id"
        ),
        vec![("residual".into(), 500)]
    );
    let (model, cost): (String, f64) = local
        .query_row(
            "SELECT model, SUM(cost_usd) FROM usage_events WHERE session_id = 'glm'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!((model.as_str(), cost), ("glm-4.6", 0.0));
    let zero: (i64, i64) = local
        .query_row(
            "SELECT COUNT(*), SUM(input_tokens) FROM usage_events WHERE session_id = 'zero'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(zero, (1, 9_013));

    drop(hermes);
    fs::remove_dir_all(&dir).expect("remove fixture directory");
}

#[test]
fn counters_that_shrink_then_regrow_count_growth_and_are_not_dropped() {
    let dir = temp_dir("shrink");
    let path = dir.join("state.db");
    let hermes = create_hermes_db(&path);
    add_session(&hermes, "s", "gpt-6.2-astra", None, None);
    record(
        &hermes,
        &Usage {
            input: 100,
            ..usage("s", "gpt-6.2-astra", "custom", "")
        },
        false,
    );
    let local = local_db();
    assert_eq!(poll_once(&path, &local, 0).expect("first"), 1);

    // 누적값이 줄면 아무것도 넣지 않고 기준점만 낮춘다.
    hermes
        .execute(
            "UPDATE session_model_usage SET input_tokens = 50, api_call_count = 0 WHERE session_id = 's'",
            [],
        )
        .unwrap();
    assert_eq!(poll_once(&path, &local, 0).expect("shrink"), 0);
    assert_eq!(totals(&local).1, 100);

    // 예전과 같은 누적값(100/1콜)으로 다시 자라도 증가분이 조용히 버려지지 않는다.
    hermes
        .execute(
            "UPDATE session_model_usage SET input_tokens = 100, api_call_count = 1 WHERE session_id = 's'",
            [],
        )
        .unwrap();
    assert_eq!(poll_once(&path, &local, 0).expect("regrow"), 1);
    assert_eq!(totals(&local).1, 150);

    drop(hermes);
    fs::remove_dir_all(&dir).expect("remove fixture directory");
}

#[test]
fn app_server_exclusion_is_sticky_and_keeps_auxiliary_rows() {
    let dir = temp_dir("app-server");
    let path = dir.join("state.db");
    let hermes = create_hermes_db(&path);
    add_session(
        &hermes,
        "codex",
        "gpt-6.2-astra",
        None,
        Some(r#"{"codex_thread_id":"thr_1"}"#),
    );
    record(
        &hermes,
        &Usage {
            input: 777_777,
            ..usage("codex", "gpt-6.2-astra", "openai-codex", "")
        },
        false,
    );
    // app-server 부모의 background review 는 codex_responses 직접 호출 → rollout 에 없다.
    record(
        &hermes,
        &Usage {
            input: 40,
            ..usage(
                "codex",
                "gpt-6.2-astra",
                "openai-codex",
                "background_review",
            )
        },
        true,
    );
    // thread id 없이 prompt_cache_clock 의 reason 으로만 보이는 세션도 app-server 로 본다.
    add_session(&hermes, "clock", "gpt-6.2-astra", None, None);
    hermes
        .execute(
            "UPDATE sessions SET prompt_cache_clock = '{\"reason\":\"codex_app_server\"}' WHERE id = 'clock'",
            [],
        )
        .unwrap();
    record(
        &hermes,
        &Usage {
            input: 555,
            ..usage("clock", "gpt-6.2-astra", "openai-codex", "")
        },
        false,
    );
    let local = local_db();
    poll_once(&path, &local, 0).expect("first poll");
    assert_eq!(
        totals(&local).1,
        40,
        "본 루프는 rollout 쪽, 보조 호출만 Hermes 쪽"
    );

    // resume 실패처럼 표시 키가 지워진 채 본 루프 토큰이 늘어도 계속 뺀다.
    hermes
        .execute(
            "UPDATE sessions SET model_config = '{}', prompt_cache_clock = NULL",
            [],
        )
        .unwrap();
    record(
        &hermes,
        &Usage {
            input: 1_000,
            last_seen: T0 + 60.0,
            ..usage("codex", "gpt-6.2-astra", "openai-codex", "")
        },
        false,
    );
    record(
        &hermes,
        &Usage {
            input: 2,
            last_seen: T0 + 61.0,
            ..usage("codex", "gpt-6.2-astra", "openai-codex", "title_generation")
        },
        true,
    );
    poll_once(&path, &local, 0).expect("second poll");
    assert_eq!(totals(&local).1, 42);
    let sticky: i64 = local
        .query_row("SELECT COUNT(*) FROM hermes_codex_sessions", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(sticky, 2);

    drop(hermes);
    fs::remove_dir_all(&dir).expect("remove fixture directory");
}

fn opus_usage(session: &str, calls: i64, input: i64) -> Usage<'_> {
    Usage {
        session,
        model: "opus",
        provider: "anthropic",
        task: "",
        calls,
        input,
        output: 10,
        cache_read: 100,
        cache_write: 0,
        reasoning: 0,
        last_seen: T0 + 10.0,
    }
}

#[test]
fn state_dbs_reads_default_and_profile_dbs_once() {
    let home = temp_dir("profiles-home");
    let root = home.join(".hermes");
    fs::create_dir_all(root.join("profiles/omh-tui")).unwrap();
    fs::create_dir_all(root.join("profiles/empty")).unwrap();
    create_hermes_db(&root.join("state.db"));
    create_hermes_db(&root.join("profiles/omh-tui/state.db"));
    let custom = temp_dir("profiles-custom");
    create_hermes_db(&custom.join("state.db"));

    // HERMES_HOME 이 프로필 폴더를 가리키면 같은 파일이라 한 번만 읽는다.
    let scopes = |hermes_home: Option<&Path>| -> Vec<String> {
        super::state_dbs(&home, hermes_home)
            .into_iter()
            .map(|db| db.scope)
            .collect()
    };
    assert_eq!(
        scopes(Some(&root.join("profiles/omh-tui"))),
        vec![String::new(), "profile:omh-tui".to_owned()]
    );
    // 기본 위치 밖의 HERMES_HOME 은 따로 읽는다. state.db 가 없는 프로필은 넣지 않는다.
    assert_eq!(
        scopes(Some(&custom)),
        vec![
            String::new(),
            "profile:omh-tui".to_owned(),
            format!("home:{}", custom.display()),
        ]
    );
    // Hermes 미설치: 빈 목록.
    assert!(super::state_dbs(&temp_dir("profiles-none"), None).is_empty());
}

#[test]
fn profile_db_usage_is_collected_without_colliding_with_default_db() {
    let home = temp_dir("profiles-collect");
    let root = home.join(".hermes");
    fs::create_dir_all(root.join("profiles/omh-tui")).unwrap();
    let default_db = create_hermes_db(&root.join("state.db"));
    let profile_db = create_hermes_db(&root.join("profiles/omh-tui/state.db"));
    // 두 DB 에 같은 세션 id 가 있어도 따로 센다.
    for (conn, calls, input) in [(&default_db, 1, 100), (&profile_db, 2, 400)] {
        add_session(conn, "same-id", "opus", None, None);
        record(conn, &opus_usage("same-id", calls, input), false);
    }
    let local = local_db();
    let dbs = super::state_dbs(&home, None);

    let inserted: usize = dbs
        .iter()
        .map(|db| super::poll_db(db, &local, 0).expect("poll"))
        .sum();
    assert_eq!(inserted, 3, "기본 1건 + 프로필 2건");
    assert_eq!(totals(&local).1, 500);

    // 기본 DB 기준점 키는 v0.9.12 와 같고, 프로필 키에만 scope 가 붙는다.
    let keys = sum_by(
        &local,
        "SELECT key, input_tokens FROM hermes_baselines ORDER BY key",
    );
    assert_eq!(
        keys,
        vec![
            (
                "profile:omh-tui|same-id:opus:anthropic:main".to_owned(),
                400
            ),
            ("same-id:opus:anthropic:main".to_owned(), 100),
        ]
    );

    // 다시 읽어도 늘지 않는다.
    let again: usize = dbs
        .iter()
        .map(|db| super::poll_db(db, &local, 0).expect("poll again"))
        .sum();
    assert_eq!(again, 0);
}
