use super::{persist_buckets, poll_once, read_buckets, resolve_model, SOURCE};
use rusqlite::{params, Connection};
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
             last_activity_at REAL, api_call_count INTEGER DEFAULT 0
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
             cache_read_tokens, cache_write_tokens, reasoning_tokens, first_seen, last_seen)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)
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
            u.last_seen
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
    let buckets = read_buckets(&path, 0.0).expect("read");
    assert_eq!(
        persist_buckets(&local, &buckets, after_t0).expect("persist"),
        0
    );
    assert_eq!(totals(&local).0, 0);

    // 이후 활동분만 들어가고, usage_events 가 purge 돼도 기준점 덕분에 다시 들어가지 않는다.
    record(
        &hermes,
        &Usage {
            session: "old",
            model: "opus",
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
    assert!(read_buckets(&path, 0.0).is_ok());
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
