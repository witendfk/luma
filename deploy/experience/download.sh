#!/usr/bin/env bash
set -euo pipefail
umask 077
# The short-lived HTTPS URL arrives on stdin, never stored in release metadata.
IFS= read -r archive_url
[[ "$archive_url" == https://* ]] || { echo 'Missing HTTPS artifact URL' >&2; exit 1; }
release_dir=$(cd -- "$(dirname -- "$0")" && pwd)
cd "$release_dir"
printf '%s\n' "$archive_url" | python3 "$release_dir/download.py"
python3 -m zipfile -e parallel-release.zip .
test "$(cat version)" = "$(basename "$release_dir")"
sha256sum -c SHA256SUMS
rm -- parallel-release.zip
bash release.sh
