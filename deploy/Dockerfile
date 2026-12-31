# Images for a self-hosted Loxo server in workspace mode: `api` (the backend, its
# migrations and the packed CLI it hands out) and `web` (the Next.js server).
# Build from the repository root:
#   docker build -f deploy/Dockerfile --target api -t loxo-api .
#   docker build -f deploy/Dockerfile --target web -t loxo-web .

FROM node:24-bookworm-slim AS deps
WORKDIR /src
COPY . .
RUN npm ci --no-audit --no-fund

FROM deps AS build-api
RUN npm run build -w packages/cli && npx tsx backend/scripts/build.ts

FROM deps AS build-web
# Empty means the web calls the API on its own origin, behind the same proxy.
ARG API_URL=
ENV NEXT_PUBLIC_API_URL=$API_URL NEXT_OUTPUT=standalone NEXT_TELEMETRY_DISABLED=1
RUN npm run build -w frontend

FROM node:24-bookworm-slim AS api
WORKDIR /app
ENV NODE_ENV=production LOXO_MODE=workspace PORT=4000 \
    LOXO_MIGRATIONS_DIR=/app/drizzle LOXO_CLI_DIR=/app/cli
COPY --from=build-api /src/backend/dist/ ./
COPY --from=build-api /src/backend/drizzle ./drizzle
COPY --from=build-api /src/packages/cli/dist/loxo-*.tgz ./cli/
USER node
EXPOSE 4000
CMD ["node", "server.mjs"]

FROM node:24-bookworm-slim AS web
WORKDIR /app
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1
COPY --from=build-web /src/frontend/.next/standalone ./
COPY --from=build-web /src/frontend/.next/static ./frontend/.next/static
COPY --from=build-web /src/frontend/public ./frontend/public
USER node
EXPOSE 3000
CMD ["node", "frontend/server.js"]
