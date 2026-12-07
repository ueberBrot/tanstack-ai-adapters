FROM oven/bun:1.4.5 AS bun

FROM node:24.23.0-bookworm
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN npm install --global pnpm@12.26.0
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY bench bench
COPY src src
CMD ["node", "bench/run.ts"]
