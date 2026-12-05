FROM node:20-alpine AS build
RUN corepack enable && corepack prepare pnpm@10.19.0 --activate
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile
ENV VITE_API_BASE="" VITE_DEV_LOGIN=false
RUN pnpm build:h5

FROM nginx:1.28-alpine
COPY deploy/experience/h5.nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/miniapp/dist/build/h5 /usr/share/nginx/html
EXPOSE 80
