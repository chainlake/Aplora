# Build context is the chainlake-console repository root.
#
# VITE_GATEWAY_BASE_URL is intentionally empty: gateway-client.ts then uses
# relative /api/... paths and the nginx proxy below keeps browser + API
# same-origin, so gateway CORS never blocks the console.
#
# Authentication is resolved at runtime from /api/public/auth-config, so
# no OIDC values need to be baked into the bundle.
#
# The Gateway upstream is a runtime value (GATEWAY_UPSTREAM, host:port):
# the stock nginx entrypoint renders /etc/nginx/templates/*.template with
# envsubst on container start. The default is a placeholder — set
# GATEWAY_UPSTREAM to your Gateway service when deploying, e.g.
#   docker run -e GATEWAY_UPSTREAM=gateway.internal:8080 ...

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
# Resilient install: GH runners occasionally flake on registry fetches.
# npm-level fetch retries plus one full second attempt; only if both fail
# do we dump npm's debug log (BuildKit shows just the tail of a failed
# step, so without this the real cause is invisible) and fail the build.
RUN npm ci --legacy-peer-deps --ignore-scripts --no-audit --no-fund \
      --fetch-retries=5 --fetch-retry-maxtimeout=120000 || \
    (sleep 20 && npm ci --legacy-peer-deps --ignore-scripts --no-audit --no-fund \
      --fetch-retries=5 --fetch-retry-maxtimeout=120000) || \
  (echo '--- npm debug log (tail) ---' && tail -n 100 /root/.npm/_logs/*.log 2>&1; exit 1)
COPY . .
ENV VITE_GATEWAY_BASE_URL=""
ENV VITE_AUTH_PROVIDER=""
ENV VITE_AUTH_AUTHORITY=""
ENV VITE_AUTH_CLIENT_ID=""
ENV VITE_AUTH_API_RESOURCE=""
ENV VITE_ZITADEL_AUTHORITY=""
ENV VITE_ZITADEL_CLIENT_ID=""
RUN npm run build

FROM nginx:alpine
ENV GATEWAY_UPSTREAM="gateway.example.com:8080"
COPY <<'EOF' /etc/nginx/templates/default.conf.template
server {
    listen 8080;
    server_name _;
    root /usr/share/nginx/html;
    index index.html;

    location /api/ {
        proxy_pass http://${GATEWAY_UPSTREAM};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_buffering off;
        proxy_read_timeout 600s;
    }

    location = /api/health {
        proxy_pass http://${GATEWAY_UPSTREAM};
        proxy_buffering off;
    }

    location / {
        try_files $uri $uri/ /index.html;
    }
}
EOF
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 8080
