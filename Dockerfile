# Stage 1: Build frontend
FROM node:26-alpine AS frontend-build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN npm run build

# Stage 2: Build backend
FROM node:26-alpine AS backend-build
WORKDIR /app/backend
COPY backend/package.json backend/package-lock.json* ./
RUN npm ci --ignore-scripts --no-audit --no-fund
# better-sqlite3 ships prebuilt binaries for musl x64 and arm64. Other platforms
# (e.g. 32-bit ARM) compile it from source with npm's bundled node-gyp.
RUN if ! node -e "require('better-sqlite3')(':memory:').close()" 2>/dev/null; then \
      apk add --no-cache python3 make g++ \
      && cd node_modules/better-sqlite3 \
      && node "$(npm root -g)/npm/node_modules/node-gyp/bin/node-gyp.js" rebuild --release --nodedir=/usr/local \
      && node -e "require('better-sqlite3')(':memory:').close()"; \
    fi
COPY backend/ .
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

# Stage 3: Production
FROM node:26-alpine
# The runtime starts Node directly and does not need npm or its dependencies.
RUN apk upgrade --no-cache \
    && apk add --no-cache nginx su-exec \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

# Copy frontend
COPY --from=frontend-build /app/dist /usr/share/nginx/html
COPY --from=frontend-build /app/public/locales /usr/share/nginx/html/locales
COPY docker/nginx.conf /etc/nginx/http.d/default.conf
COPY docker/security-headers.conf /etc/nginx/security-headers.conf

# Copy backend
WORKDIR /app
COPY --from=backend-build /app/backend/dist ./backend/
COPY --from=backend-build /app/backend/node_modules ./backend/node_modules
COPY --from=backend-build /app/backend/package.json ./backend/

# Data volume for SQLite (database and media). The backend runs as `node`
# (uid 1000); docker/entrypoint.sh hands volumes from older images to it.
RUN mkdir -p /app/data && chown node:node /app/data
VOLUME /app/data
COPY --chmod=755 docker/entrypoint.sh /usr/local/bin/gardener-entrypoint

ENV NODE_ENV=production
ENV DB_PATH=/app/data/gardener.db
ENV PORT=3001

EXPOSE 80

# The entrypoint starts as root (nginx binds port 80, volume and secret
# hand-over), then execs the CMD as `node`: Node is PID 1 and gets SIGTERM.
ENTRYPOINT ["gardener-entrypoint"]
CMD ["node", "backend/index.js"]
