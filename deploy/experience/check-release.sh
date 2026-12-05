#!/usr/bin/env bash
# Isolated failure-path checks: no daemon, SSH, real DB or model is contacted.
set -euo pipefail
source_dir=$(cd -- "$(dirname -- "$0")" && pwd)
test_root=$(mktemp -d)
trap 'rm -rf "$test_root"' EXIT
mkdir -p "$test_root/bin"
cat > "$test_root/bin/docker" <<'MOCK'
#!/usr/bin/env bash
set -eu
echo "${LUMA_RELEASE:-load}: $*" >> "$MOCK_LOG"
if [[ "$*" == *'pg_dump'* ]]; then echo 'test-backup'; fi
if [[ "$*" == *'run --rm migrate'* && "${MOCK_FAILURE:-}" == migration ]]; then exit 1; fi
if [[ "$*" == *'up -d --no-build'* && "${MOCK_FAILURE:-}" == startup && "$LUMA_RELEASE" == "$NEW_VERSION" ]]; then exit 1; fi
if [[ "$*" == *'exec -T web'* && "${MOCK_FAILURE:-}" == proxy && "$LUMA_RELEASE" == "$NEW_VERSION" ]]; then exit 1; fi
MOCK
chmod +x "$test_root/bin/docker"
if ! command -v flock >/dev/null 2>&1; then
  # macOS has no flock. These checks exercise release ordering, not OS locking.
  printf '#!/bin/sh\nexit 0\n' > "$test_root/bin/flock"
  chmod +x "$test_root/bin/flock"
fi
export PATH="$test_root/bin:$PATH"
export NEW_VERSION=1111111111111111111111111111111111111111
old_version=2222222222222222222222222222222222222222
for scenario in success startup proxy migration checksum; do
  case_root="$test_root/$scenario"
  release="$case_root/incoming/$NEW_VERSION"
  mkdir -p "$release"
  cp "$source_dir/release.sh" "$source_dir/runtime.yml" "$release/"
  printf '%s\n' POSTGRES_PASSWORD=test-only > "$case_root/.env"
  printf '%s\n' "$NEW_VERSION" > "$release/version"
  printf '%s\n' archive > "$release/images.tar.gz"
  printf '%s\n' "$old_version" > "$case_root/current-version"
  (cd "$release" && sha256sum images.tar.gz runtime.yml release.sh version > SHA256SUMS)
  if [[ "$scenario" == checksum ]]; then echo corrupt >> "$release/images.tar.gz"; fi
  export MOCK_LOG="$case_root/docker.log" MOCK_FAILURE="$scenario" LUMA_DEPLOY_ROOT="$case_root"
  if bash "$release/release.sh" > "$case_root/output" 2>&1; then
    [[ "$scenario" == success ]] || { cat "$case_root/output"; exit 1; }
    [[ "$(cat "$case_root/current-version")" == "$NEW_VERSION" ]]
    test -s "$case_root/backups/$NEW_VERSION.dump"
    test -L "$case_root/current"
    test ! -f "$release/images.tar.gz"
  else
    [[ "$scenario" != success ]] || { cat "$case_root/output"; exit 1; }
    [[ "$(cat "$case_root/current-version")" == "$old_version" ]]
    if [[ "$scenario" == startup || "$scenario" == proxy ]]; then
      grep -q "$old_version: .*up -d --no-build" "$MOCK_LOG"
    elif [[ "$scenario" == migration ]]; then
      ! grep -q 'up -d --no-build' "$MOCK_LOG"
    else
      test ! -e "$MOCK_LOG"
    fi
  fi
  echo "PASS: $scenario"
done
