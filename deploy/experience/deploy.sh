#!/bin/sh
set -eu

deployment_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
deploy_h5=0
case "${1:-}" in
  --h5) deploy_h5=1 ;;
  "") ;;
  *) printf '%s\n' '用法：deploy.sh [--h5]' >&2; exit 1 ;;
esac
if [ ! -f "$deployment_dir/.env" ]; then
  printf '%s\n' '缺少 deploy/experience/.env，请先配置数据库、模型和登录凭据。' >&2
  exit 1
fi

compose() {
  if [ "$deploy_h5" = 1 ]; then
    docker compose --env-file "$deployment_dir/.env" -f "$deployment_dir/compose.yml" -f "$deployment_dir/h5.yml" "$@"
  else
    docker compose --env-file "$deployment_dir/.env" -f "$deployment_dir/compose.yml" "$@"
  fi
}

docker compose version >/dev/null
# 只校验，不输出展开后的凭据。
compose config --quiet
if [ "$deploy_h5" = 1 ]; then compose build api web; else compose build api; fi
compose up -d postgres
# 仅应用版本化迁移，不使用 migrate dev/reset，不删除现有数据卷。
compose run --rm migrate
if [ "$deploy_h5" = 1 ]; then
  compose up -d --no-build --wait --wait-timeout 180 api worker web
else
  compose up -d --no-build --wait --wait-timeout 180 api worker
fi
compose ps
printf '%s\n' '服务已启动；H5 默认使用 8080 端口，继续核对公网健康检查与手机实际体验。'
