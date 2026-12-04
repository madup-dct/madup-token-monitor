use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::SystemTime;

/// 계정 홈 후보 — `auth_modified` 는 일반 파일 `auth.json` 의 수정 시각 (없으면 None).
struct HomeCandidate<'a> {
    path: &'a Path,
    auth_modified: Option<SystemTime>,
}

static CODEX_HOME: OnceLock<PathBuf> = OnceLock::new();

pub(crate) fn codex_home() -> &'static Path {
    CODEX_HOME.get_or_init(resolve_current_codex_home).as_path()
}

/// 계정 한도용 `codex_home()`(OnceLock) 과 달리 **캐시 없이 매번 fresh 해석**한다.
/// watcher 의 주기 재스캔이 기동 뒤 생긴 계정 홈(orca 등)을 흡수하려면 매 주기 재해석이
/// 필요하므로 pub(crate) 로 노출한다. 계정 식별/한도 경로는 여전히 OnceLock 을 써서
/// mid-run 계정 identity flip 을 막는다.
pub(crate) fn resolve_current_codex_home() -> PathBuf {
    let explicit = std::env::var_os("CODEX_HOME").map(PathBuf::from);
    let default = dirs::home_dir()
        .map(|home| home.join(".codex"))
        .unwrap_or_else(|| PathBuf::from(".codex"));
    let orca = dirs::config_dir()
        .map(|config| config.join("orca/codex-runtime-home/home"))
        .unwrap_or_else(|| default.clone());
    resolve_codex_home(
        explicit.as_deref(),
        HomeCandidate {
            path: &default,
            auth_modified: regular_auth_modified(&default),
        },
        HomeCandidate {
            path: &orca,
            auth_modified: regular_auth_modified(&orca),
        },
    )
}

fn regular_auth_modified(home: &Path) -> Option<SystemTime> {
    let metadata = fs::symlink_metadata(home.join("auth.json")).ok()?;
    if !metadata.file_type().is_file() {
        return None;
    }
    // mtime 을 못 읽는 파일시스템이면 존재만으로 후보 자격을 준다 (가장 오래된 시각 취급).
    Some(metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH))
}

/// Orca 홈은 auth.json 이 기본 홈보다 같거나 최근일 때만 선택한다.
/// Orca 로그인이 남아 있기만 하면 무조건 Orca 를 고르던 이전 규칙은, Orca 를 안 쓰고
/// 기본 `~/.codex`(Codex CLI/Desktop)로 다른 계정을 쓰는 사용자의 한도를 몇 달 전 Orca
/// 계정으로 고정시켜 업로드가 끊겼다 (관측 30분 초과 → 계정 한도 비활성).
/// Codex 는 사용 중 토큰을 갱신하며 auth.json 을 다시 쓰므로 mtime 이 실사용 계정의 신호다.
fn resolve_codex_home(
    explicit: Option<&Path>,
    default: HomeCandidate<'_>,
    orca: HomeCandidate<'_>,
) -> PathBuf {
    if let Some(path) = explicit {
        return path.to_path_buf();
    }
    match (orca.auth_modified, default.auth_modified) {
        (Some(orca_at), Some(default_at)) if orca_at >= default_at => orca.path.to_path_buf(),
        (Some(_), None) => orca.path.to_path_buf(),
        _ => default.path.to_path_buf(),
    }
}

#[cfg(test)]
mod tests {
    use super::{resolve_codex_home, HomeCandidate};
    use std::path::Path;
    use std::time::{Duration, SystemTime};

    fn at(secs: u64) -> Option<SystemTime> {
        Some(SystemTime::UNIX_EPOCH + Duration::from_secs(secs))
    }

    fn home(path: &str, auth_modified: Option<SystemTime>) -> HomeCandidate<'_> {
        HomeCandidate {
            path: Path::new(path),
            auth_modified,
        }
    }

    #[test]
    fn resolves_explicit_home_before_discovered_homes() {
        let selected = resolve_codex_home(
            Some(Path::new("explicit")),
            home("default", at(1)),
            home("orca", at(2)),
        );
        assert_eq!(selected, Path::new("explicit"));
    }

    #[test]
    fn resolves_orca_home_when_its_auth_is_newer() {
        let selected = resolve_codex_home(None, home("default", at(1)), home("orca", at(2)));
        assert_eq!(selected, Path::new("orca"));
    }

    #[test]
    fn resolves_default_home_when_orca_auth_is_stale() {
        // Orca 로그인이 몇 달 전에 멈췄고 기본 홈에서 다른 계정을 쓰는 경우.
        let selected = resolve_codex_home(None, home("default", at(200)), home("orca", at(100)));
        assert_eq!(selected, Path::new("default"));
    }

    #[test]
    fn resolves_orca_home_when_default_has_no_auth() {
        let selected = resolve_codex_home(None, home("default", None), home("orca", at(1)));
        assert_eq!(selected, Path::new("orca"));
    }

    #[test]
    fn resolves_default_home_when_orca_has_no_auth() {
        let selected = resolve_codex_home(None, home("default", at(1)), home("orca", None));
        assert_eq!(selected, Path::new("default"));
    }
}
