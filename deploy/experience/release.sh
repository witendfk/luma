#!/usr/bin/env bash
set -euo pipefail
umask 077

# Uploaded by CI. Runtime credentials live outside versioned releases.
release_dir=$(cd -- "$(dirname -- "$0")" && pwd)
deploy_root=${LUMA_DEPLOY_ROOT:-/opt/luma}
version=$(cat "$release_dir/version")
[[ "$version" =~ ^[0-9a-f]{40}$ ]] || { echo 'Invalid release version' >&2; exit 1; }
test -f "$deploy_root/.env" || { echo "Configure $deploy_root/.env first" >&2; exit 1; }
mkdir -p "$deploy_root/backups"
exec 9>"$deploy_root/deploy.lock"
flock -n 9 || { echo 'Another deployment is running' >&2; exit 1; }
cd "$release_dir"
sha256sum -c SHA256SUMS
docker load -i images.tar.gz
cp "$deploy_root/.env" "$release_dir/.env"
export LUMA_RELEASE="$version"
compose() { docker compose --env-file "$release_dir/.env" -f "$release_dir/runtime.yml" "$@"; }
compose config --quiet
compose up -d --wait --wait-timeout 120 postgres
# A logical backup is made before every migration. No database reset/down -v.
compose exec -T postgres pg_dump -U luma -d luma -Fc > "$deploy_root/backups/$version.dump.tmp"
mv "$deploy_root/backups/$version.dump.tmp" "$deploy_root/backups/$version.dump"
compose run --rm migrate
previous=$(cat "$deploy_root/current-version" 2>/dev/null || true)
start_and_check() {
  compose up -d --no-build --wait --wait-timeout 240 api worker web || return 1
  compose exec -T api node -e "fetch('http://127.0.0.1:4000/api/health').then(r=>r.json()).then(b=>{if(!b.ok||b.data.db!=='up')process.exit(1)}).catch(()=>process.exit(1))" || return 1
  compose exec -T web wget -q --spider http://127.0.0.1/api/health || return 1
}
if ! start_and_check; then
  echo 'New release failed health checks.' >&2
  if [[ "$previous" =~ ^[0-9a-f]{40}$ ]]; then
    echo "Restoring application images: $previous (database is not downgraded)." >&2
    LUMA_RELEASE="$previous" compose up -d --no-build --wait --wait-timeout 240 api worker web
  fi
  exit 1
fi
printf '%s\n' "$version" > "$deploy_root/current-version.tmp"
mv "$deploy_root/current-version.tmp" "$deploy_root/current-version"
ln -sfn "$release_dir" "$deploy_root/current"
compose ps
# The running images remain in Docker; discard only this generated transfer archive.
rm -- "$release_dir/images.tar.gz"
echo "Released $version"
