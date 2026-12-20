# Stage 1: Build frontend
FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS frontend-build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN npm run build

# Stage 2: Build backend
FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS backend-build
# better-sqlite3 ships no prebuilt binary for this platform, so it is compiled from source
RUN apk add --no-cache python3 make g++
WORKDIR /app/backend
COPY backend/package.json backend/package-lock.json* ./
RUN npm ci --ignore-scripts --no-audit --no-fund
RUN cd node_modules/better-sqlite3 && node /usr/local/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js rebuild --release --nodedir=/usr/local
COPY backend/ .
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

# Stage 3: Production
FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
# The runtime starts Node directly and does not need npm or its dependencies.
RUN apk upgrade --no-cache \
    && apk add --no-cache nginx \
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

# Data volume for SQLite
RUN mkdir -p /app/data
VOLUME /app/data

ENV NODE_ENV=production
ENV DB_PATH=/app/data/gardener.db
ENV PORT=3001

EXPOSE 80

CMD sh -c "nginx && node backend/index.js"
