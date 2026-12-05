# 手机浏览器 H5 演示

## GitHub Actions 自动部署

工作流为 `.github/workflows/deploy.yml`。`feature`/`main` 推送和 PR 执行发布脚本回归、数据库迁移、教学流程测试、类型检查及 H5/微信构建；只有 `feature` 的检查通过且仓库变量 `LUMA_DEPLOY_ENABLED=true`，才发布到 `demo` 环境。配置完成后，日常只需向 `feature` 推送代码；也可在 Actions 页面选择该分支手动运行。

GitHub 托管运行器构建 linux/amd64 镜像，将 API/worker、H5 和 PostgreSQL 镜像一起压缩成 Actions 产物，保留两天；SSH只发送小型下载脚本和临时签名URL，由服务器通过32路分段HTTPS拉取（校验分段长度及完整发布包SHA256），不依赖GitHub到国内服务器的单路SSH大文件上传。API镜像及CI安装Noto中文字体，避免服务器缺字；历史文字排版测试不依赖macOS专属字高。服务器不安装 Node/pnpm、不拉取源码，也不依赖临时访问 Docker Hub。首次构建和上传较慢，后续构建使用 GitHub 缓存；上传仍是完整镜像包。

仓库 Actions Secrets：

| 名称 | 内容 |
| --- | --- |
| `LUMA_DEPLOY_HOST` | 服务器地址 |
| `LUMA_DEPLOY_USER` | 专用部署账号 |
| `LUMA_DEPLOY_SSH_KEY` | 该账号的 SSH 私钥 |
| `LUMA_DEPLOY_KNOWN_HOSTS` | 已通过服务器控制台核对的 SSH 主机公钥 |

SSH 端口默认 22，可用仓库变量 `LUMA_DEPLOY_PORT` 修改。部署账号需能使用 Docker，并拥有 `/opt/luma`；Docker 组权限相当于服务器管理权限。不要把模型密钥或数据库密码放进工作流、镜像或源码。

服务器首次准备：将运行配置放在 `/opt/luma/.env`（账号私有，权限 600），内容参考本目录 `.env.example`；填写独立数据库密码、学生体验码及实际模型配置，移除开发电脑的 localhost 代理。放行 H5 端口，默认 8080，保留已有站点。准备完成后再启用发布变量。

服务器需curl、Python3及flock（OpenCloudOS已具备）。每次发布下载到 `/opt/luma/incoming/<commit>`，校验 SHA256、加部署锁、导入镜像、等待数据库、备份、执行 `prisma migrate deploy`，然后启动 API/worker/web 并检查 API 的数据库状态和 nginx 代理。通过后才更新 `/opt/luma/current-version` 和 `current` 链接；成功后删除本次传输包。数据库和图片使用持久卷，和手动部署共用 `luma-experience` 项目名，切换方式前应先核对实际卷归属。

迁移失败不替换应用；启动或代理检查失败时，有旧版本才自动恢复旧应用镜像。**不自动回滚数据库**，迁移必须兼容旧应用。备份位于 `/opt/luma/backups/<commit>.dump`，恢复需人工核对；禁止 `down -v`、重置数据库或为恢复演示删除学生记录。服务器保留旧镜像和备份，磁盘不足时先核对当前/回退版本，再人工清理，不自动全局 prune。

查看运行状态：

```sh
cd /opt/luma/current
export LUMA_RELEASE=$(cat /opt/luma/current-version)
docker compose --env-file .env -f runtime.yml ps
docker compose --env-file .env -f runtime.yml logs --tail=100 api worker web
```

故障先查看 GitHub Actions 对应步骤及服务器日志。检查失败不发布，迁移/回退结果不能替代真实教学验收；发布成功后仍需验证登录、流式对话、图文和手记。

## 手动部署

在服务器的仓库根目录执行：

```sh
cp deploy/experience/.env.example deploy/experience/.env
# 编辑 .env：填写 POSTGRES_PASSWORD、OPENAI_API_KEY、OPENAI_BASE_URL、模型配置、LUMA_WEB_ACCESS_CODES
sh deploy/experience/deploy.sh --h5
```

手机打开 `http://服务器地址:8080`，输入体验码。多个学生用不同的长随机体验码，以逗号分隔；体验码和模型密钥只放在服务器 `.env`，不写入前端。只使用 H5 时微信两项可留空。端口由 `LUMA_WEB_PORT` 设置；已有域名/HTTPS 入口可反向代理至此端口。

web 容器提供静态页面，并将同源 `/api` 转发给 API；SSE 缓冲已关闭，上传上限 10 MB。API 与 worker 共用持久图片卷；数据库迁移使用 migrate deploy，不重置或清空已有数据。部署脚本会等待健康检查。

仅更新前端也可在本地执行 `pnpm build:h5`，将 `apps/miniapp/dist/build/h5` 上传到普通静态站点，并参考 `h5.nginx.conf` 配置同源 API。浏览器代码不应指向开发电脑的 localhost。部署后的手机软键盘、拍照/相册、图片阅读和完整作答流程需再实测。
