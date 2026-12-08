FROM oven/bun:1 AS base
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY src/ src/
COPY scripts/ scripts/
COPY migrations-pg/ migrations-pg/
COPY tsconfig.json ./

EXPOSE 8080

CMD ["bun", "run", "src/server.ts"]
