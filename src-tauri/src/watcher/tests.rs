use super::{
    claude_roots, dedupe_dirs, detect_source, detect_source_for, extract_project_for,
    persist_since, rescan_dirs, reset_if_truncated, watch_dirs_for, FileState,
};
use crate::models::{ToolCall, UsageEvent};
use std::path::Path;

#[test]
fn configured_codex_home_is_watched_and_classified_as_codex() {
    // Given: Codex is running from an isolated home with another account token.
    let home = Path::new("/users/example");
    let codex_home = Path::new("/runtime/codex-home");
    let session = codex_home.join("sessions/2026/07/15/rollout.jsonl");

    // When: the watcher resolves its roots and classifies that session.
    let dirs = watch_dirs_for(home, codex_home);
    let source = detect_source_for(&session, &codex_home.join("sessions"));

    // Then: usage from the configured Codex home enters the Codex pipeline.
    assert!(dirs.contains(&codex_home.join("sessions")));
    assert_eq!(source, "codex");
}

#[test]
fn default_codex_usage_does_not_freeze_when_account_home_differs() {
    // Given: account limits use Orca's isolated Codex home, while a regular
    // Codex CLI session continues writing to the user's default home.
    let home = Path::new("/users/example");
    let account_home = Path::new("/runtime/codex-home");
    let default_session = home.join(".codex/sessions/2026/07/15/rollout.jsonl");

    // When: the watcher resolves every usage root.
    let dirs = watch_dirs_for(home, account_home);
    let source = detect_source_for(&default_session, &account_home.join("sessions"));

    // Then: both session streams remain observable after an account switch.
    assert!(
        dirs.contains(&home.join(".codex/sessions")),
        "default Codex usage root is missing, so its token total will freeze"
    );
    assert!(dirs.contains(&account_home.join("sessions")));
    assert_eq!(source, "codex");
}

#[test]
fn orca_runtime_home_is_codex_even_when_account_home_is_default() {
    // Given: orca 계정 홈이 앱 기동 *후* 생겨 OnceLock 은 기본 ~/.codex 를 가리킨다.
    // 주기 재스캔은 orca 세션을 걷지만, detect_source 는 여전히 기본 홈 sessions 를
    // 인자로 받으므로 orca 경로는 starts_with 브랜치를 못 탄다.
    let default_sessions = Path::new("/users/example/.codex/sessions");
    let orca_session = Path::new(
        "/users/example/Library/Application Support/orca/codex-runtime-home/home/sessions/2026/07/28/rollout.jsonl",
    );

    // When: 기본 홈 sessions 로는 prefix-match 되지 않는 orca 파일을 분류한다.
    let source = detect_source_for(orca_session, default_sessions);

    // Then: `codex-runtime-home` substring 브랜치가 잡아 codex 로 분류된다
    // (없으면 "unknown" 으로 조용히 드롭 → orca 수집 0).
    assert_eq!(source, "codex");
}

#[test]
fn truncated_file_resets_offset_and_parser_state() {
    let state = FileState {
        offset: 100,
        buffer: "partial".to_owned(),
        parser: crate::parser::ParseState::default(),
    };

    let reset = reset_if_truncated(10, state);

    assert_eq!(reset.offset, 0);
    assert!(reset.buffer.is_empty());
}

fn usage_event(ts: i64, message_id: &str) -> UsageEvent {
    UsageEvent {
        id: None,
        source: "claude".into(),
        model: Some("claude-opus-4-8".into()),
        ts,
        input_tokens: Some(100),
        output_tokens: Some(10),
        cache_read: None,
        cache_write: None,
        cache_write_5m: None,
        cache_write_1h: None,
        cost_usd: Some(1.0),
        project: None,
        session_id: Some("sess".into()),
        message_id: Some(message_id.into()),
        request_id: Some(message_id.into()),
    }
}

fn tool_call(ts: i64, tool_name: &str) -> ToolCall {
    ToolCall {
        id: None,
        source: "claude".into(),
        ts,
        tool_name: tool_name.into(),
        mcp_server: None,
        plugin_id: None,
    }
}

// 회귀: 파일 offset 이 메모리 전용이라 재기동마다 JSONL 을 전량 재파싱한다.
// 보존 컷오프 이전 이벤트를 걸러내지 않으면 retention 이 지운 옛 데이터가 매번 되살아난다.
#[test]
fn persist_skips_events_older_than_retention_cutoff() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    crate::db::migrate(&conn).unwrap();
    let cutoff = 1_000_000i64;

    persist_since(
        &conn,
        &[
            usage_event(cutoff - 1, "old"),
            usage_event(cutoff, "boundary"),
            usage_event(cutoff + 1, "new"),
        ],
        &[tool_call(cutoff - 1, "Read"), tool_call(cutoff, "Edit")],
        cutoff,
    )
    .unwrap();

    let events: i64 = conn
        .query_row("SELECT COUNT(*) FROM usage_events", [], |r| r.get(0))
        .unwrap();
    let calls: i64 = conn
        .query_row("SELECT COUNT(*) FROM tool_calls", [], |r| r.get(0))
        .unwrap();
    assert_eq!(events, 2, "컷오프 시점(=경계) 이상만 저장");
    assert_eq!(calls, 1);

    let oldest: i64 = conn
        .query_row("SELECT MIN(ts) FROM usage_events", [], |r| r.get(0))
        .unwrap();
    assert_eq!(oldest, cutoff);
}

fn temp_home(name: &str) -> std::path::PathBuf {
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock after epoch")
        .as_nanos();
    let home = std::env::temp_dir().join(format!("watcher-{name}-{}-{nonce}", std::process::id()));
    std::fs::create_dir_all(&home).expect("create fixture home");
    home
}

#[test]
fn every_claude_config_dir_with_projects_is_watched() {
    // Given: CLAUDE_CONFIG_DIR 로 계정을 나눠 쓰는 홈 (~/.claude-sub 에만 로그가 쌓이는 상태 포함).
    let home = temp_home("claude-dirs");
    for dir in [
        ".claude/projects",
        ".claude-sub/projects/-Users-me-repo",
        ".claude-work/projects",
        ".claude-acct4",
    ] {
        std::fs::create_dir_all(home.join(dir)).unwrap();
    }
    std::fs::write(home.join(".claude.json"), "{}").unwrap();
    let codex_home = home.join(".codex");

    // When
    let dirs = dedupe_dirs(watch_dirs_for(&home, &codex_home));

    // Then: projects 가 있는 모든 Claude 설정 폴더, projects 없는 폴더·파일은 제외.
    assert!(dirs.contains(&home.join(".claude/projects")));
    assert!(dirs.contains(&home.join(".claude-sub/projects")));
    assert!(dirs.contains(&home.join(".claude-work/projects")));
    assert!(!dirs
        .iter()
        .any(|d| d.starts_with(home.join(".claude-acct4"))));
    assert!(!dirs
        .iter()
        .any(|d| d.starts_with(home.join(".claude.json"))));
    std::fs::remove_dir_all(&home).unwrap();
}

#[cfg(unix)]
#[test]
fn symlinked_or_nested_projects_dirs_are_walked_once() {
    // Given: ~/.claude-alias/projects 가 ~/.claude-sub/projects 를 가리키는 심볼릭 링크.
    let home = temp_home("claude-symlink");
    std::fs::create_dir_all(home.join(".claude-sub/projects/p1")).unwrap();
    std::fs::create_dir_all(home.join(".claude-alias")).unwrap();
    std::os::unix::fs::symlink(
        home.join(".claude-sub/projects"),
        home.join(".claude-alias/projects"),
    )
    .unwrap();
    // 다른 감시 폴더 안에 들어 있는 폴더도 한 번만.
    let nested = home.join(".claude-sub/projects/p1");

    // When
    let mut dirs = watch_dirs_for(&home, &home.join(".codex"));
    dirs.push(nested.clone());
    let deduped = dedupe_dirs(dirs);

    // Then: 같은 실제 폴더는 처음 나온 원래 경로(이름순으로 .claude-alias) 하나만 남는다.
    let claude: Vec<_> = deduped
        .iter()
        .filter(|d| {
            d.starts_with(home.join(".claude-sub")) || d.starts_with(home.join(".claude-alias"))
        })
        .collect();
    assert_eq!(claude, vec![&home.join(".claude-alias/projects")]);
    assert!(!deduped.contains(&nested));
    std::fs::remove_dir_all(&home).unwrap();
}

#[cfg(unix)]
#[test]
fn project_and_source_come_from_any_claude_root_including_symlink_targets() {
    // Given: 링크 실제 경로에는 `.claude` 문자열이 없다.
    let home = temp_home("claude-roots");
    let store = home.join("store/projects");
    std::fs::create_dir_all(store.join("-Users-me-repo")).unwrap();
    std::fs::create_dir_all(home.join(".claude-sub/projects/-Users-me-sub")).unwrap();
    std::fs::create_dir_all(home.join(".claude-work")).unwrap();
    std::os::unix::fs::symlink(&store, home.join(".claude-work/projects")).unwrap();
    let roots = claude_roots(&home);

    // When: notify 가 실제 경로로, 걷기가 원래 경로로 보고하는 두 경우.
    let canonical_store = std::fs::canonicalize(&store).unwrap();
    let via_target = canonical_store.join("-Users-me-repo/session.jsonl");
    let via_link = home.join(".claude-work/projects/-Users-me-repo/session.jsonl");
    let sub = home.join(".claude-sub/projects/-Users-me-sub/abc.jsonl");

    // Then
    for path in [&via_target, &via_link] {
        assert_eq!(
            extract_project_for(path, &roots).as_deref(),
            Some("-Users-me-repo")
        );
        assert_eq!(detect_source(path, &roots), "claude");
    }
    assert_eq!(
        extract_project_for(&sub, &roots).as_deref(),
        Some("-Users-me-sub")
    );
    assert_eq!(detect_source(&sub, &roots), "claude");
    assert_eq!(
        extract_project_for(Path::new("/elsewhere/x/y.jsonl"), &roots),
        None
    );
    std::fs::remove_dir_all(&home).unwrap();
}

#[test]
fn home_without_any_claude_dir_is_normal() {
    // Given: Claude Code 를 한 번도 안 쓴 홈 (~/.claude, ~/.claude-* 모두 없음).
    let home = temp_home("claude-none");

    // When
    let dirs = dedupe_dirs(watch_dirs_for(&home, &home.join(".codex")));
    let roots = claude_roots(&home);

    // Then: 오류 없이 감시 대상만 비고, 판정용 루트는 기본 경로 하나뿐이다.
    assert!(dirs.is_empty(), "{dirs:?}");
    assert_eq!(roots, vec![home.join(".claude/projects")]);
    std::fs::remove_dir_all(&home).unwrap();
}

#[test]
fn claude_dir_created_after_startup_is_picked_up_by_rescan() {
    // Given: 기동 시점에는 ~/.claude/projects 만 있다.
    let home = temp_home("claude-late");
    std::fs::create_dir_all(home.join(".claude/projects")).unwrap();
    let codex_home = home.join(".codex");
    let mut seen = std::collections::HashSet::new();
    let first = rescan_dirs(&home, &codex_home, &mut seen);
    assert_eq!(first, vec![(home.join(".claude/projects"), true)]);

    // When: 기동 뒤 새 계정 폴더가 생긴다 (CLAUDE_CONFIG_DIR=~/.claude-new 첫 실행).
    std::fs::create_dir_all(home.join(".claude-new/projects/-Users-me-repo")).unwrap();
    let second = rescan_dirs(&home, &codex_home, &mut seen);

    // Then: 새 폴더만 새로 감시하고, 판정용 루트에도 들어간다.
    assert_eq!(
        second,
        vec![
            (home.join(".claude/projects"), false),
            (home.join(".claude-new/projects"), true)
        ]
    );
    let roots = claude_roots(&home);
    assert!(roots.contains(&home.join(".claude-new/projects")));
    let session = home.join(".claude-new/projects/-Users-me-repo/s.jsonl");
    assert_eq!(
        extract_project_for(&session, &roots).as_deref(),
        Some("-Users-me-repo")
    );
    assert_eq!(detect_source(&session, &roots), "claude");
    std::fs::remove_dir_all(&home).unwrap();
}
