# Luma 服务端镜像：Next.js 服务与任务执行进程共用，命令不同。
# 单机体验版使用同一个镜像和共享图片卷。
FROM node:20-alpine

# Prisma 的查询引擎在 musl 上动态链接 OpenSSL，alpine 基础镜像不保证带齐库和 openssl 命令；缺了要到运行期才暴露
# 手记/图示在 Linux 上通过 Pango 绘制中文，基础镜像不含中文字形。
RUN apk add --no-cache openssl fontconfig font-noto-cjk

# corepack 的垫片要写 /usr/local/bin，必须用 root；其余目录提前交给自带的 node 用户（uid 1000）：
# /app 供 pnpm 在根工作区创建 node_modules，/home/node 是 pnpm 的 store、缓存与 corepack 下载目录所在
RUN corepack enable \
  && mkdir -p /app /home/node/.local/share/pnpm /home/node/.cache \
  && chown -R node:node /app /home/node
WORKDIR /app

COPY --chown=node:node . .

# 固定 pnpm 的 store 位置（$PNPM_HOME/store），不随 HOME 变化落到不可写的路径
ENV PNPM_HOME=/home/node/.local/share/pnpm
# 安装和构建都以 node 身份进行
USER node

RUN corepack prepare pnpm@10.19.0 --activate \
  && mkdir -p /app/apps/server/.luma \
  && pnpm install --frozen-lockfile \
  && pnpm --filter @luma/server prisma:generate \
  && pnpm build:server

# 必须放在 install 与构建之后：提前设会让 pnpm 跳过 devDependencies，prisma generate 和 next build 都会失败。
# worker 用 tsx 启动，同样依赖这里安装好的 devDependencies。
ENV NODE_ENV=production

EXPOSE 4000

# 服务：pnpm --filter @luma/server start
# 任务进程（另起容器）：pnpm --filter @luma/server worker
CMD ["pnpm", "--filter", "@luma/server", "start"]
