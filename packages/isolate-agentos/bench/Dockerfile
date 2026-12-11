FROM node:24.23.0-bookworm
RUN npm install --global pnpm@12.26.0
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/isolate-agentos/package.json packages/isolate-agentos/
RUN pnpm install --frozen-lockfile --ignore-scripts
WORKDIR /app/packages/isolate-agentos
COPY packages/isolate-agentos/bench bench
COPY packages/isolate-agentos/src src
CMD ["node", "bench/run.ts"]
