# 手机浏览器 H5 演示

在服务器的仓库根目录执行：

```sh
cp deploy/experience/.env.example deploy/experience/.env
# 编辑 .env：填写 POSTGRES_PASSWORD、OPENAI_API_KEY、OPENAI_BASE_URL、模型配置、LUMA_WEB_ACCESS_CODES
sh deploy/experience/deploy.sh --h5
```

手机打开 `http://服务器地址:8080`，输入体验码。多个学生用不同的长随机体验码，以逗号分隔；体验码和模型密钥只放在服务器 `.env`，不写入前端。只使用 H5 时微信两项可留空。端口由 `LUMA_WEB_PORT` 设置；已有域名/HTTPS 入口可反向代理至此端口。

web 容器提供静态页面，并将同源 `/api` 转发给 API；SSE 缓冲已关闭，上传上限 10 MB。API 与 worker 共用持久图片卷；数据库迁移使用 migrate deploy，不重置或清空已有数据。部署脚本会等待健康检查。

仅更新前端也可在本地执行 `pnpm build:h5`，将 `apps/miniapp/dist/build/h5` 上传到普通静态站点，并参考 `h5.nginx.conf` 配置同源 API。浏览器代码不应指向开发电脑的 localhost。部署后的手机软键盘、拍照/相册、图片阅读和完整作答流程需再实测。
