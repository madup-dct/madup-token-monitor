#!/usr/bin/env bash
# 버전 일치 검사 — PR CI(.github/workflows/ci.yml)와 자동 릴리스가 같은 규칙을 쓴다.
#   1) package.json 과 src-tauri/tauri.conf.json 의 version 이 같다.
#   2) docs/RELEASE_NOTES.md 에 그 버전 항목 "## vX.Y.Z (YYYY-MM-DD)" 가 있다
#      (macos-release.yml 이 이 항목을 릴리스 본문으로 쓴다).
#   3) RELEASE_NOTES 에 '미발행' 버전 머리줄이 없다 — 버전·노트는 수정 PR 안에서 함께 올린다.
# 로컬 실행: bash scripts/check-version.sh
set -euo pipefail
cd "$(dirname "$0")/.."

fail() { echo "::error::$1"; exit 1; }

VERSION="$(node -p "require('./package.json').version")"
CONF_VERSION="$(node -p "require('./src-tauri/tauri.conf.json').version")"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "package.json version 형식이 X.Y.Z 가 아님: $VERSION"
[ "$VERSION" = "$CONF_VERSION" ] || fail "version 불일치 — package.json($VERSION) vs tauri.conf.json($CONF_VERSION)"

ESCAPED="${VERSION//./\\.}"
grep -qE "^## v${ESCAPED} \([0-9]{4}-[0-9]{2}-[0-9]{2}\)$" docs/RELEASE_NOTES.md \
  || fail "docs/RELEASE_NOTES.md 에 '## v${VERSION} (YYYY-MM-DD)' 항목이 없음"

if grep -nE '^## v.*미발행' docs/RELEASE_NOTES.md; then
  fail "docs/RELEASE_NOTES.md 에 '미발행' 항목이 남아 있음 — 버전을 올리고 날짜를 적는다"
fi

echo "version check ok: v${VERSION}"
