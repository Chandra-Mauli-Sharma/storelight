# Storelight for teams: a server with a page, so that nobody needs a database password.
# docker run -p 8420:8420 -v storelight:/data ghcr.io/chandra-mauli-sharma/storelight
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN npm run build:server && mkdir /data

FROM node:24-alpine
ENV NODE_ENV=production STORELIGHT_DATA=/data STORELIGHT_HOST=0.0.0.0
WORKDIR /app
COPY --from=build /app/package.json /app/LICENSE ./
COPY --from=build /app/out/server out/server
COPY --from=build /app/out/team out/team
COPY --from=build --chown=node:node /data /data
USER node
VOLUME /data
EXPOSE 8420
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.STORELIGHT_PORT || 8420) + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "out/server/start.mjs"]
