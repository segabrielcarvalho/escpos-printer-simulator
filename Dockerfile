# syntax=docker/dockerfile:1

# Node.js 24 runs the TypeScript sources directly (type stripping): no build step.
ARG NODE_IMAGE=node:24-alpine

# ---- stage 1: install dev tools, type-check and run the whole test suite ----
FROM ${NODE_IMAGE} AS test
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY web ./web
COPY test ./test
RUN npm run typecheck && npm test \
 && touch /app/.tests-passed

# ---- stage 2: runtime (no node_modules: zero runtime dependencies) ----
FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.title="escpos-printer-simulator" \
      org.opencontainers.image.description="Network ESC/POS thermal printer simulator with a live web viewer" \
      org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production \
    DATA_DIR=/data \
    HTTP_PORT=8080 \
    PRINTER_PORT=9100
WORKDIR /app
# Copying the marker makes the runtime stage depend on the tests passing.
COPY --from=test /app/.tests-passed /app/.tests-passed
COPY package.json ./
COPY src ./src
COPY web ./web
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
# 9100/tcp raw printing (more printers use 9101, 9102...), 8080/tcp web UI + API,
# 5353/udp mDNS and 161/udp SNMP (only when LAN_MODE / MDNS_ENABLED / SNMP_ENABLED)
EXPOSE 9100 8080 5353/udp 161/udp
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.HTTP_PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
STOPSIGNAL SIGTERM
CMD ["node", "src/main.ts"]
