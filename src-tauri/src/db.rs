use rusqlite::{Connection, Result, params};
use std::path::PathBuf;
use crate::models::{UsageEvent, ToolCall};

pub fn db_path() -> PathBuf {
    let base = dirs::data_dir().unwrap_or_else(|| PathBuf::from("."));
    base.join("madup-token-monitor").join("data.db")
}

pub fn open() -> Result<Connection> {
    let path = db_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).ok();
    }
    let conn = Connection::open(&path)?;
    // busy_timeout — watcher INSERT burst 와 sync/트레이 폴링의 동시 open 에서
    // SQLITE_BUSY 즉시 실패 대신 대기. 증분 sync 의 워터마크 트랜잭션 보호.
    conn.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;",
    )?;
    // migrate 는 프로세스당 1회 — DDL/일회성 청소/recalc 가 매 open 마다 풀스캔 도는
    // 비용 제거 (sync 1회당 open 6회 실측). 단가표·플러그인 레지스트리는 앱 시작 시점
    // 고정(OnceLock)이라 런타임 재실행의 의미도 없다.
    static MIGRATED: std::sync::Mutex<bool> = std::sync::Mutex::new(false);
    {
        let mut done = MIGRATED.lock().unwrap_or_else(|e| e.into_inner());
        if !*done {
            migrate(&conn)?;
            *done = true;
        }
    }
    Ok(conn)
}

pub(crate) fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS usage_events (
            id              INTEGER PRIMARY KEY,
            source          TEXT NOT NULL,
            model           TEXT,
            ts              INTEGER NOT NULL,
            input_tokens    INTEGER,
            output_tokens   INTEGER,
            cache_read      INTEGER,
            cache_write     INTEGER,
            cache_write_5m  INTEGER,
            cache_write_1h  INTEGER,
            cost_usd        REAL,
            project         TEXT,
            session_id      TEXT,
            message_id      TEXT,
            request_id      TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage_events(ts);
        -- ai-token-monitor와 동일한 dedup key. 같은 응답이 여러 jsonl에 미러되어도
        -- (message_id, request_id) 조합으로 한 번만 카운트.
        CREATE UNIQUE INDEX IF NOT EXISTS uniq_usage_msg
            ON usage_events(message_id, request_id);

        CREATE TABLE IF NOT EXISTS tool_calls (
            id        INTEGER PRIMARY KEY,
            source    TEXT,
            ts        INTEGER,
            tool_name TEXT,
            mcp_server TEXT,
            plugin_id TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_tool_ts ON tool_calls(ts);
        CREATE UNIQUE INDEX IF NOT EXISTS uniq_tool_call
            ON tool_calls(source, ts, tool_name);

        CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);

        -- Hermes 세션 누적 카운터 중 이미 usage_events 로 옮긴 양 (hermes.rs 참고).
        -- usage_events 와 달리 보존기간 purge 대상이 아니다: 오래 사는 gateway 세션의 옛 delta 가
        -- purge 돼도 기준점이 남아 있어야 같은 토큰을 오늘 날짜로 다시 넣지 않는다.
        CREATE TABLE IF NOT EXISTS hermes_baselines (
            key           TEXT PRIMARY KEY,
            input_tokens  INTEGER NOT NULL,
            output_tokens INTEGER NOT NULL,
            cache_read    INTEGER NOT NULL,
            cache_write   INTEGER NOT NULL,
            api_calls     INTEGER NOT NULL
        );

        -- codex app-server 로 한 번이라도 보인 Hermes 세션 (hermes.rs 참고). 표시 키가 나중에
        -- 지워져도 본 루프 토큰을 Codex rollout 과 두 번 세지 않도록 영구 기록한다.
        CREATE TABLE IF NOT EXISTS hermes_codex_sessions (session_id TEXT PRIMARY KEY);",
    )?;

    // 기존 DB의 누락된 컬럼 추가 (idempotent)
    let _ = conn.execute("ALTER TABLE usage_events ADD COLUMN message_id TEXT", []);
    let _ = conn.execute("ALTER TABLE usage_events ADD COLUMN request_id TEXT", []);
    let _ = conn.execute("ALTER TABLE usage_events ADD COLUMN cache_write_5m INTEGER", []);
    let _ = conn.execute("ALTER TABLE usage_events ADD COLUMN cache_write_1h INTEGER", []);

    // 옛 (source, session_id, ts, model, tokens) UNIQUE INDEX는 약해서 중복 허용 — 제거
    let _ = conn.execute("DROP INDEX IF EXISTS uniq_usage_event", []);
    // 일회성 partial index 시도 흔적 제거 (있으면)
    let _ = conn.execute("DROP INDEX IF EXISTS uniq_usage_msg_id", []);

    // ── 일회성 plugin_id 청소 ───────────────────────────────────────────────
    // 옛 휴리스틱: 하이픈 있는 mcp_server를 그대로 plugin_id로 복사 (mcp-atlassian, slack-bot,
    // plugin_oh-my-claudecode_t 등 → 모두 plugin으로 잘못 카운트). 새 파서는 plugin_<name>_t
    // 형식만 plugin_id로 인정. 옛 row 정리:
    //   1) plugin_id == mcp_server 인 row → plugin_id NULL (대부분 일반 MCP 서버였음)
    //   2) mcp_server 가 plugin_<name>_t 형식이면 <name> 만 추출해서 plugin_id에 재기입
    // 재분류 row 수를 누적 — 0건이 아니면 tool 워터마크를 리셋해 증분 sync 가
    // in-place 변경(id 불변이라 dirty 로 안 잡힘)을 Supabase 에 반영하게 한다.
    let mut reclassified = 0usize;
    reclassified += conn
        .execute(
            "UPDATE tool_calls SET plugin_id = NULL
         WHERE plugin_id IS NOT NULL AND plugin_id = mcp_server",
            [],
        )
        .unwrap_or(0);
    // SQLite SUBSTR(s, start, length) — 1-indexed. 'plugin_'(7) 다음 시작, 끝 '_t'(2) 제거.
    reclassified += conn
        .execute(
            "UPDATE tool_calls
         SET plugin_id = SUBSTR(mcp_server, 8, LENGTH(mcp_server) - 9)
         WHERE mcp_server LIKE 'plugin_%_t'
           AND LENGTH(mcp_server) > 9",
            [],
        )
        .unwrap_or(0);
    // Claude Code 플러그인은 MCP TOP에 보이지 않게 mcp_server NULL로 정리.
    reclassified += conn
        .execute(
            "UPDATE tool_calls
         SET mcp_server = NULL
         WHERE mcp_server LIKE 'plugin_%_t'",
            [],
        )
        .unwrap_or(0);
    // 플러그인 레지스트리(~/.claude/plugins/cache 폴더명) 기준으로 옛 분류 보정 —
    // 설치된 플러그인 ID와 일치하는 mcp_server 는 plugin_id 로 이동.
    for plugin_id in crate::plugins::known_plugin_ids() {
        reclassified += conn
            .execute(
                "UPDATE tool_calls
             SET plugin_id = ?1, mcp_server = NULL
             WHERE mcp_server = ?1",
                params![plugin_id],
            )
            .unwrap_or(0);
    }
    if reclassified > 0 {
        // recalc 와 같은 패턴: 워터마크 삭제 + 세대 증가 (sync 도중이면 전진 포기 유도).
        let _ = conn.execute(
            "DELETE FROM sync_state WHERE key = ?1",
            params![SYNC_WM_TOOL],
        );
        let _ = conn.execute(
            "INSERT INTO sync_state (key, value) VALUES (?1, '1')
             ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1",
            params![SYNC_RECALC_GEN],
        );
    }

    // ── cost 재계산 ─────────────────────────────────────────────────────────
    // 기본: 단가표에 없던 신규 모델(예: claude-fable-5)이 cost_usd=0 으로 적재된 이벤트만
    // 현재 단가표로 보정. 단가가 여전히 없는 모델(<synthetic> 등)은 0 유지라 idempotent.
    // 단가표 지문이 이전 기동과 다르면(단가 교정 릴리즈 후 첫 기동·구버전 업그레이드)
    // cost>0 이벤트까지 전량 재계산 — 2026-09 Sonnet 5·Fable 5.1 과대 계상 소급 경로.
    //
    // 보정(UPDATE) + 워터마크 삭제 + 세대 증가 + 지문 기록을 한 트랜잭션으로 묶는다 —
    // "보정은 됐는데 재업로드 강제는 누락" 되는 부분 실패를 차단하고,
    // 실패 시 전체 롤백돼 다음 open 의 recalc 가 처음부터 재시도한다 (자가복구).
    let fingerprint = crate::pricing::price_table_fingerprint();
    let price_table_changed =
        get_sync_state(conn, PRICING_FINGERPRINT).as_deref() != Some(fingerprint.as_str());
    if let Ok(tx) = conn.unchecked_transaction() {
        let recalc = recalc_cost_events(&tx, price_table_changed).and_then(|fixed| {
            if price_table_changed {
                set_sync_state(&tx, PRICING_FINGERPRINT, &fingerprint)?;
            }
            Ok(fixed)
        });
        match recalc {
            Ok(fixed) if fixed > 0 => {
                // cost 소급 보정은 기존 usage_events row(id ≤ 워터마크)를 바꾸므로
                // usage 워터마크만 삭제해 1회 전체 재업로드를 강제한다
                // (tool_calls 집계는 cost 와 무관 — TOOL 워터마크는 유지).
                // 세대 카운터는 "sync 진행 중에 보정이 끼어든" 경우 sync 종료부가
                // 워터마크 전진을 포기하게 하는 신호 (aggregator 참조).
                let reset = tx
                    .execute("DELETE FROM sync_state WHERE key = ?1", params![SYNC_WM_USAGE])
                    .and_then(|_| {
                        tx.execute(
                            "INSERT INTO sync_state (key, value) VALUES (?1, '1')
                             ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1",
                            params![SYNC_RECALC_GEN],
                        )
                    });
                match reset {
                    Ok(_) => {
                        let _ = tx.commit();
                    }
                    Err(e) => eprintln!("[recalc] watermark reset failed (rolled back): {e}"),
                }
            }
            Ok(_) => {
                let _ = tx.commit();
            }
            Err(e) => eprintln!("[recalc] failed: {e}"),
        }
    }

    Ok(())
}

/// 증분 sync 워터마크 키 — aggregator 가 마지막 업로드 시점의 MAX(id) 를 기록.
pub const SYNC_WM_USAGE: &str = "last_synced_usage_event_id";
pub const SYNC_WM_TOOL: &str = "last_synced_tool_call_id";
/// 마지막으로 업로드한 user_id — 계정 전환 시 워터마크를 무시하고 새 계정 명의로
/// 전체 백필하기 위한 바인딩.
pub const SYNC_LAST_USER: &str = "last_synced_user_id";
/// cost 소급 보정 세대 — recalc 가 row 를 고칠 때마다 +1. sync 는 시작/종료 세대가
/// 다르면 워터마크를 전진시키지 않아, 보정 직후의 전체 재업로드 강제가 덮어써지지 않는다.
pub const SYNC_RECALC_GEN: &str = "recalc_generation";
/// 마지막 기동에서 적용한 단가표 지문(pricing::price_table_fingerprint). 불일치·미기록이면
/// migrate 가 cost>0 이벤트까지 전량 재계산한다.
pub const PRICING_FINGERPRINT: &str = "pricing_fingerprint";

pub fn get_sync_state(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row(
        "SELECT value FROM sync_state WHERE key = ?1",
        params![key],
        |r| r.get(0),
    )
    .ok()
}

pub fn set_sync_state(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "INSERT OR REPLACE INTO sync_state (key, value) VALUES (?1, ?2)",
        params![key, value],
    )?;
    Ok(())
}

/// (id, model, input, output, cache_read, cache_write, cache_write_5m, cache_write_1h, cost_usd)
type CostRow = (i64, String, i64, i64, i64, i64, i64, i64, f64);

/// 이벤트 cost_usd 를 현재 단가표 기준으로 재계산. 값이 달라진 row 수를 돌려준다.
/// `all_rows=false`: cost=0/NULL 만 — 단가 매칭 실패로 0 이었던 모델이 이후 pricing.json 에
/// 추가되면 소급 보정. `all_rows=true`: 단가표 자체가 바뀐 뒤 첫 기동 — cost>0 row 도 재계산.
fn recalc_cost_events(conn: &Connection, all_rows: bool) -> Result<usize> {
    let cost_filter = if all_rows {
        "1 = 1"
    } else {
        "(cost_usd = 0 OR cost_usd IS NULL)"
    };
    let mut stmt = conn.prepare(&format!(
        "SELECT id, model, COALESCE(input_tokens,0), COALESCE(output_tokens,0),
                COALESCE(cache_read,0), COALESCE(cache_write,0),
                COALESCE(cache_write_5m,0), COALESCE(cache_write_1h,0),
                COALESCE(cost_usd,0.0)
         FROM usage_events
         WHERE {cost_filter} AND model IS NOT NULL AND model != ''"
    ))?;
    let rows: Vec<CostRow> = stmt
        .query_map([], |r| {
            Ok((
                r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?,
                r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?,
            ))
        })?
        .flatten()
        .collect();

    let mut fixed = 0;
    for (id, model, inp, out, cr, cw, cw5, cw1, old_cost) in rows {
        // 5m/1h 분리 컬럼이 비어 있는 옛 이벤트는 cache_write 전체를 5m(1.25x, 보수적)로 간주.
        let (cw5, cw1) = if cw5 == 0 && cw1 == 0 { (cw, 0) } else { (cw5, cw1) };
        let cost = crate::pricing::calc_cost_usd(&model, inp, out, cr, cw5, cw1);
        if (cost - old_cost).abs() > 1e-9 {
            conn.execute(
                "UPDATE usage_events SET cost_usd = ?1 WHERE id = ?2",
                params![cost, id],
            )?;
            fixed += 1;
        }
    }
    Ok(fixed)
}

pub fn insert_usage_event(conn: &Connection, e: &UsageEvent) -> Result<()> {
    let inserted = conn.execute(
        "INSERT OR IGNORE INTO usage_events
            (source, model, ts, input_tokens, output_tokens, cache_read, cache_write, cache_write_5m, cache_write_1h, cost_usd, project, session_id, message_id, request_id)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
        params![
            e.source, e.model, e.ts,
            e.input_tokens, e.output_tokens,
            e.cache_read, e.cache_write,
            e.cache_write_5m, e.cache_write_1h,
            e.cost_usd, e.project, e.session_id,
            e.message_id, e.request_id,
        ],
    )?;
    // 기동 시 백그라운드 재파싱에서 구버전이 일반 입력에 섞어 저장한 Codex 캐시 쓰기를
    // 원본으로 복구한다. 기존 id/dedup key/토큰 총합은 보존하고 복구된 행만 갱신한다.
    if inserted == 0 && e.source == "codex" && e.cache_write.unwrap_or(0) > 0 {
        let tx = conn.unchecked_transaction()?;
        let repaired = tx.execute(
            "UPDATE usage_events
             SET input_tokens = ?1, cache_write = ?2, cache_write_5m = ?3,
                 cache_write_1h = ?4, cost_usd = ?5
             WHERE source = 'codex' AND message_id = ?6 AND request_id = ?7
               AND model = ?8 AND COALESCE(cache_write, 0) = 0
               AND COALESCE(cache_write_5m, 0) = 0 AND COALESCE(cache_write_1h, 0) = 0
               AND input_tokens = ?1 + ?2 AND cache_read = ?9 AND output_tokens = ?10",
            params![
                e.input_tokens, e.cache_write, e.cache_write_5m, e.cache_write_1h,
                e.cost_usd, e.message_id, e.request_id, e.model, e.cache_read, e.output_tokens,
            ],
        )?;
        if repaired > 0 {
            tx.execute("DELETE FROM sync_state WHERE key = ?1", params![SYNC_WM_USAGE])?;
            tx.execute(
                "INSERT INTO sync_state (key, value) VALUES (?1, '1')
                 ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1",
                params![SYNC_RECALC_GEN],
            )?;
        }
        tx.commit()?;
    }
    Ok(())
}

pub fn insert_tool_call(conn: &Connection, t: &ToolCall) -> Result<()> {
    conn.execute(
        "INSERT OR IGNORE INTO tool_calls (source, ts, tool_name, mcp_server, plugin_id)
         VALUES (?1,?2,?3,?4,?5)",
        params![t.source, t.ts, t.tool_name, t.mcp_server, t.plugin_id],
    )?;
    Ok(())
}

/// Returns unix-ms range for the given range string.
/// 모든 range를 local-tz 자정 기준 + Postgres `kst_today() - interval 'N days'`(0021)와
/// 일치하는 "오늘 자정 - N일" 시작점으로 통일. 사내 RPC와 동일 정의 (KST 달력 경계).
pub fn range_bounds(range: &str) -> (i64, i64) {
    use chrono::{Duration, Local, TimeZone};
    let now = chrono::Utc::now().timestamp_millis();
    let today_local = Local::now().date_naive();
    let midnight_ms = |d: chrono::NaiveDate| -> i64 {
        Local
            .from_local_datetime(&d.and_hms_opt(0, 0, 0).unwrap())
            .single()
            .map(|dt| dt.timestamp_millis())
            .unwrap_or(now)
    };
    let start = match range {
        "today" | "1d" => midnight_ms(today_local),
        "7d" => midnight_ms(today_local - Duration::days(7)),
        "30d" => midnight_ms(today_local - Duration::days(30)),
        "90d" => midnight_ms(today_local - Duration::days(90)),
        "365d" => midnight_ms(today_local - Duration::days(365)),
        // weekly/monthly 그룹핑이 의미 있는 옵션 리스트 (월/년) 를 만들려면
        // SQLite 의 모든 기록을 모아야 함. local DB 라 양이 제한적.
        "all" => 0,
        _ => midnight_ms(today_local),
    };
    (start, now)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE usage_events (
                id INTEGER PRIMARY KEY, source TEXT NOT NULL, model TEXT, ts INTEGER NOT NULL,
                input_tokens INTEGER, output_tokens INTEGER, cache_read INTEGER, cache_write INTEGER,
                cache_write_5m INTEGER, cache_write_1h INTEGER, cost_usd REAL,
                project TEXT, session_id TEXT, message_id TEXT, request_id TEXT
            );",
        )
        .unwrap();
        conn
    }

    // 회귀: 단가표 누락으로 cost=0 적재된 fable 이벤트가 소급 보정되는지.
    #[test]
    fn test_recalc_zero_cost_events() {
        let conn = test_conn();
        conn.execute_batch(
            "INSERT INTO usage_events (source, model, ts, input_tokens, output_tokens, cache_read, cache_write, cache_write_5m, cache_write_1h, cost_usd)
             VALUES ('claude', 'claude-fable-5', 1, 1000000, 0, 0, 0, 0, 0, 0.0),
                    ('claude', '<synthetic>', 2, 1000000, 0, 0, 0, 0, 0, 0.0),
                    ('claude', 'claude-fable-5', 3, 0, 0, 0, 1000000, 0, 0, 0.0),
                    ('claude', 'claude-opus-4-8', 4, 1000000, 0, 0, 0, 0, 0, 5.0);",
        )
        .unwrap();

        let fixed = recalc_cost_events(&conn, false).unwrap();
        assert_eq!(fixed, 2, "fable 2건만 보정 (<synthetic> 0 유지, 기존 cost>0 미변경)");

        let fable: f64 = conn
            .query_row("SELECT cost_usd FROM usage_events WHERE ts = 1", [], |r| r.get(0))
            .unwrap();
        assert!((fable - 10.0).abs() < 0.001, "fable input 1M → $10, got {fable}");

        // 5m/1h 미분리 cache_write 는 5m(1.25x) 보수 처리: 1M * $10 * 1.25 = $12.5
        let cache_only: f64 = conn
            .query_row("SELECT cost_usd FROM usage_events WHERE ts = 3", [], |r| r.get(0))
            .unwrap();
        assert!((cache_only - 12.5).abs() < 0.001, "cache_write fallback, got {cache_only}");

        let synthetic: f64 = conn
            .query_row("SELECT cost_usd FROM usage_events WHERE ts = 2", [], |r| r.get(0))
            .unwrap();
        assert_eq!(synthetic, 0.0, "단가 없는 모델은 0 유지");
    }

    #[test]
    fn test_sync_state_roundtrip() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();

        assert_eq!(get_sync_state(&conn, SYNC_WM_USAGE), None, "미설정 키는 None");
        set_sync_state(&conn, SYNC_WM_USAGE, "42").unwrap();
        assert_eq!(get_sync_state(&conn, SYNC_WM_USAGE).as_deref(), Some("42"));
        // INSERT OR REPLACE — 같은 키 재기록 시 덮어쓰기.
        set_sync_state(&conn, SYNC_WM_USAGE, "100").unwrap();
        assert_eq!(get_sync_state(&conn, SYNC_WM_USAGE).as_deref(), Some("100"));
    }

    #[test]
    fn astra_63_backfill() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.execute_batch(
            "INSERT INTO usage_events (source, model, ts, input_tokens, output_tokens, cache_read, cost_usd)
             VALUES ('codex', 'gpt-6.3-astra', 1, 172000, 1000, 100000, 0),
                    ('hermes', 'gpt-6.3-astra', 2, 172001, 1000, 100000, NULL);",
        ).unwrap();
        set_sync_state(&conn, SYNC_WM_USAGE, "2").unwrap();
        migrate(&conn).unwrap();
        for (ts, expected) in [(1, 1.456), (2, 2.892016)] {
            let cost: f64 = conn
                .query_row("SELECT cost_usd FROM usage_events WHERE ts=?1", [ts], |r| {
                    r.get(0)
                })
                .unwrap();
            assert!((cost - expected).abs() < 1e-9, "cost={cost}");
        }
        assert_eq!(get_sync_state(&conn, SYNC_WM_USAGE), None);
        assert_eq!(recalc_cost_events(&conn, true).unwrap(), 0);
    }

    // 회귀: 5.6 세대 키가 없던 단가표로 적재된 행(Opus 5.6 → generic claude-opus $5/$25·캐시 0.1x,
    // Sonnet 5.6 → claude-sonnet-5 캐시 0.1x)은 단가표가 바뀐 첫 기동에 공식 단가로 재계산되고
    // usage 워터마크가 지워져 Supabase 에 다시 올라간다.
    #[test]
    fn test_5_6_generation_events_repriced_after_price_table_update() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        // 옛 대체 단가로 계산된 값: opus 1M 입력 $5 + 1M 캐시 읽기 $0.50, sonnet 1M 캐시 읽기 $0.20.
        conn.execute_batch(
            "INSERT INTO usage_events (source, model, ts, input_tokens, cache_read, cost_usd)
             VALUES ('claude', 'claude-opus-5-6', 1, 1000000, 1000000, 5.5),
                    ('hermes', 'claude-sonnet-5-6', 2, 0, 1000000, 0.2);",
        )
        .unwrap();
        set_sync_state(&conn, SYNC_WM_USAGE, "2").unwrap();
        set_sync_state(&conn, PRICING_FINGERPRINT, "before-5-6").unwrap();
        migrate(&conn).unwrap();
        for (ts, expected) in [(1, 4.2), (2, 0.1)] {
            let cost: f64 = conn
                .query_row(
                    "SELECT cost_usd FROM usage_events WHERE ts = ?1",
                    [ts],
                    |r| r.get(0),
                )
                .unwrap();
            assert!((cost - expected).abs() < 1e-9, "ts={ts} cost={cost}");
        }
        assert_eq!(get_sync_state(&conn, SYNC_WM_USAGE), None);
        assert_eq!(recalc_cost_events(&conn, true).unwrap(), 0);
    }

    #[test]
    fn test_gpt_6_astra_backfill_preserves_tokens_and_resets_usage_sync_once() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.execute_batch(
            "INSERT INTO usage_events
                (source, model, ts, input_tokens, output_tokens, cache_read, cost_usd)
             VALUES ('codex', 'gpt-6-astra', 1, 60000, 1000, 40000, 0.0),
                    ('codex', 'gpt-6-astra', 2, 50000, 1000, 250000, NULL);",
        )
        .unwrap();
        set_sync_state(&conn, SYNC_WM_USAGE, "2").unwrap();
        set_sync_state(&conn, SYNC_WM_TOOL, "50").unwrap();

        migrate(&conn).unwrap();

        let (rows, tokens, cost): (i64, i64, f64) = conn
            .query_row(
                "SELECT COUNT(*), SUM(input_tokens + output_tokens + cache_read), SUM(cost_usd)
                 FROM usage_events",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(rows, 2);
        assert_eq!(tokens, 402_000);
        assert!((cost - (0.69 + 1.575)).abs() < 1e-9, "cost={cost}");
        assert_eq!(get_sync_state(&conn, SYNC_WM_USAGE), None);
        assert_eq!(get_sync_state(&conn, SYNC_WM_TOOL).as_deref(), Some("50"));
        assert_eq!(get_sync_state(&conn, SYNC_RECALC_GEN).as_deref(), Some("1"));

        set_sync_state(&conn, SYNC_WM_USAGE, "2").unwrap();
        migrate(&conn).unwrap();
        assert_eq!(get_sync_state(&conn, SYNC_WM_USAGE).as_deref(), Some("2"));
        assert_eq!(get_sync_state(&conn, SYNC_RECALC_GEN).as_deref(), Some("1"));
    }

    // 회귀: 단가표가 바뀌면(지문 불일치·미기록) cost>0 이던 이벤트도 현재 단가로 재계산.
    // 2026-09 Sonnet 5($3→$2)·Fable 5.1 cache read($1→$0.25) 교정이 기존 설치에 소급되는 경로.
    #[test]
    fn test_reprice_events_when_price_table_changes() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        // 빈 DB 첫 기동: 지문만 기록, 보정 대상 없음 → 세대 증가 없음.
        assert_eq!(
            get_sync_state(&conn, PRICING_FINGERPRINT),
            Some(crate::pricing::price_table_fingerprint())
        );
        assert_eq!(get_sync_state(&conn, SYNC_RECALC_GEN), None);

        // 옛 단가(generic sonnet $3)로 적재된 sonnet-5 + 단가 불변인 opus-4-8.
        conn.execute_batch(
            "INSERT INTO usage_events (source, model, ts, input_tokens, cost_usd)
             VALUES ('claude', 'claude-sonnet-5', 1, 1000000, 3.0),
                    ('claude', 'claude-opus-4-8', 2, 1000000, 5.0);",
        )
        .unwrap();
        set_sync_state(&conn, SYNC_WM_USAGE, "2").unwrap();
        set_sync_state(&conn, SYNC_WM_TOOL, "50").unwrap();

        // 지문 일치 → cost>0 row 는 건드리지 않는다 (기동마다 풀스캔 금지).
        migrate(&conn).unwrap();
        let stale: f64 = conn
            .query_row("SELECT cost_usd FROM usage_events WHERE ts = 1", [], |r| r.get(0))
            .unwrap();
        assert!((stale - 3.0).abs() < 1e-9, "지문 일치 시 미보정, got {stale}");
        assert_eq!(get_sync_state(&conn, SYNC_WM_USAGE).as_deref(), Some("2"));

        // 지문 불일치(단가표 갱신 후 첫 기동) → 전체 재계산 + usage 워터마크 리셋 + 세대 +1.
        set_sync_state(&conn, PRICING_FINGERPRINT, "stale").unwrap();
        migrate(&conn).unwrap();
        let fixed: f64 = conn
            .query_row("SELECT cost_usd FROM usage_events WHERE ts = 1", [], |r| r.get(0))
            .unwrap();
        assert!((fixed - 2.0).abs() < 1e-9, "sonnet-5 1M input → $2, got {fixed}");
        let unchanged: f64 = conn
            .query_row("SELECT cost_usd FROM usage_events WHERE ts = 2", [], |r| r.get(0))
            .unwrap();
        assert!((unchanged - 5.0).abs() < 1e-9, "opus-4-8 는 그대로, got {unchanged}");
        assert_eq!(get_sync_state(&conn, SYNC_WM_USAGE), None);
        assert_eq!(get_sync_state(&conn, SYNC_WM_TOOL).as_deref(), Some("50"));
        assert_eq!(get_sync_state(&conn, SYNC_RECALC_GEN).as_deref(), Some("1"));
        assert_eq!(
            get_sync_state(&conn, PRICING_FINGERPRINT),
            Some(crate::pricing::price_table_fingerprint())
        );

        // 지문 미기록(구버전에서 업그레이드) 도 불일치로 취급해 재계산한다.
        conn.execute(
            "UPDATE usage_events SET cost_usd = 3.0 WHERE ts = 1",
            [],
        )
        .unwrap();
        conn.execute(
            "DELETE FROM sync_state WHERE key = ?1",
            params![PRICING_FINGERPRINT],
        )
        .unwrap();
        migrate(&conn).unwrap();
        let upgraded: f64 = conn
            .query_row("SELECT cost_usd FROM usage_events WHERE ts = 1", [], |r| r.get(0))
            .unwrap();
        assert!((upgraded - 2.0).abs() < 1e-9, "지문 미기록 → 재계산, got {upgraded}");
        assert_eq!(get_sync_state(&conn, SYNC_RECALC_GEN).as_deref(), Some("2"));
    }

    // 회귀: cost 소급 보정(fixed>0)이 일어나면 usage 워터마크 삭제 + 세대 증가로
    // 다음 sync 가 전체 재업로드(백필)로 동작해야 한다. tool 워터마크는 cost 와 무관해 유지.
    #[test]
    fn test_recalc_resets_sync_watermarks() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        set_sync_state(&conn, SYNC_WM_USAGE, "100").unwrap();
        set_sync_state(&conn, SYNC_WM_TOOL, "50").unwrap();

        // 보정 대상 없음(fixed=0) → 워터마크/세대 유지.
        migrate(&conn).unwrap();
        assert_eq!(get_sync_state(&conn, SYNC_WM_USAGE).as_deref(), Some("100"));
        assert_eq!(get_sync_state(&conn, SYNC_RECALC_GEN), None);

        // 단가표 매칭으로 보정될 cost=0 이벤트 추가 → migrate 의 recalc 가 fixed>0.
        conn.execute_batch(
            "INSERT INTO usage_events (source, model, ts, input_tokens, cost_usd)
             VALUES ('claude', 'claude-fable-5', 1, 1000000, 0.0);",
        )
        .unwrap();
        migrate(&conn).unwrap();
        assert_eq!(get_sync_state(&conn, SYNC_WM_USAGE), None);
        assert_eq!(get_sync_state(&conn, SYNC_WM_TOOL).as_deref(), Some("50"));
        assert_eq!(get_sync_state(&conn, SYNC_RECALC_GEN).as_deref(), Some("1"));

        // 두 번째 보정 → 세대 2 (카운터 증가 확인).
        conn.execute_batch(
            "INSERT INTO usage_events (source, model, ts, input_tokens, cost_usd)
             VALUES ('claude', 'claude-fable-5', 2, 1000000, 0.0);",
        )
        .unwrap();
        migrate(&conn).unwrap();
        assert_eq!(get_sync_state(&conn, SYNC_RECALC_GEN).as_deref(), Some("2"));
    }
}
