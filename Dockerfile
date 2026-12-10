# sandbox.spunto.net: the docs site (docs/, Spunto Boiler's static export) and install.sh, served by nginx on 8080.
# Built and pushed by .github/workflows/site.yml; run by the ops stack of test-2 (coderhammer/work).
FROM node:24-alpine AS build
WORKDIR /src/docs
COPY docs/package.json docs/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY docs/ ./
RUN npm run build

FROM nginx:1.29-alpine
COPY docs/nginx.conf /etc/nginx/conf.d/default.conf
# the RUM's configuration, written at each start from SPUNTO_RUM_* (empty here: no RUM)
COPY --chmod=755 docs/nginx-rum.sh /docker-entrypoint.d/40-rum.sh
RUN /docker-entrypoint.d/40-rum.sh
COPY --from=build /src/docs/dist/static /usr/share/nginx/html
COPY install.sh /usr/share/nginx/html/install.sh
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
