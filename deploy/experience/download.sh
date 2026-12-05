#!/usr/bin/env bash
set -euo pipefail
umask 077
# The short-lived HTTPS URL arrives on stdin, never stored in release metadata.
IFS= read -r archive_url
[[ "$archive_url" == https://* ]] || { echo 'Missing HTTPS artifact URL' >&2; exit 1; }
release_dir=$(cd -- "$(dirname -- "$0")" && pwd)
cd "$release_dir"
curl --fail --location --retry 3 --retry-delay 3 --connect-timeout 15 --max-time 1200 \
  "$archive_url" -o release.zip
python3 -m zipfile -e release.zip .
test "$(cat version)" = "$(basename "$release_dir")"
sha256sum -c SHA256SUMS
rm -- release.zip
bash release.sh
