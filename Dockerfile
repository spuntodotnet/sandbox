# sandbox.spunto.net: the docs site (docs/, a Spunto Boiler app on a Node server: `boiler start`), install.sh and openapi.yaml, on 8080.
# The docs are read from Spunto CMS (the list « Doc Sandbox ») when the service has CMS_API_KEY, else from the snapshot
# committed in docs/content/docs.json. Built and pushed by .github/workflows/site.yml; run on Spunto Cloud (project
# « Spunto Sandbox », service `site`), which sets SPUNTO_RUM_* (docs/lib/server.ts).
FROM mirror.gcr.io/library/node:24-slim AS build
WORKDIR /src/docs
COPY docs/package.json docs/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY docs/ ./
# the API reference is made of it, where the repository has it: one level up
COPY openapi.yaml /src/openapi.yaml
# `npm test` builds (vite build), then checks that build: the one the image serves
RUN npx tsc --noEmit && npm test && npm prune --omit=dev --no-audit --no-fund

FROM mirror.gcr.io/library/node:24-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY --from=build /src/docs/node_modules node_modules
COPY --from=build /src/docs/package.json package.json
COPY --from=build /src/docs/dist dist
COPY install.sh openapi.yaml ./
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["npx", "boiler", "start"]
