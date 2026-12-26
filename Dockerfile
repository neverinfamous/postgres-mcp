# postgres-mcp - PostgreSQL MCP Server
# Multi-stage build for optimized production image
FROM node:24-alpine AS builder

WORKDIR /app

# Upgrade packages for security & install build toolchain for native isolated-vm addon
RUN apk upgrade --no-cache && \
    apk add --no-cache python3 make g++ && \
    apk add --no-cache --repository=https://dl-cdn.alpinelinux.org/alpine/edge/main 'zlib>=1.3.2-r0'

# Copy package files first for better layer caching
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# Install pnpm and all dependencies (including devDependencies for build)
RUN npm install -g pnpm@12.29.0 && \
    pnpm install --frozen-lockfile

# Copy source code
COPY tsconfig*.json tsup.config.ts ./
COPY src/ ./src/

# Build TypeScript
RUN pnpm run build

# Prune devDependencies and make node_modules read-only before production copy (P117)
RUN pnpm prune --prod && pnpm store prune && chmod -R a-w /app/node_modules

# Production stage
FROM node:24-alpine

WORKDIR /app

# Security Notes:
# - Alpine OS packages are upgraded via `apk upgrade --no-cache` plus `zlib>=1.3.2-r0` and `musl>=1.2.6-r6` from Alpine edge.
# - Runtime vs bundled: production dependencies are installed via `pnpm@12.29.0` in the builder stage and pruned with `pnpm prune --prod`.
#   `npm`, `npx`, and `corepack` are removed from the production image to eliminate bundled npm CVEs (tar, diff, minimatch, picomatch, brace-expansion).
# - Transitive runtime packages are pinned via `pnpm-workspace.yaml` `overrides` (`cross-spawn`, `minimatch`).

# Install runtime dependencies with security fixes (curl, npm, npx, corepack excluded — reduces attack surface)
RUN apk add --no-cache ca-certificates && \
    apk upgrade --no-cache && \
    apk add --no-cache --repository=https://dl-cdn.alpinelinux.org/alpine/edge/main 'zlib>=1.3.2-r0' 'musl>=1.2.6-r6' && \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /root/.npm

# Create non-root user and isolate writable audit state before copying immutable app layers
RUN addgroup -g 1001 -S appgroup && \
    adduser -u 1001 -S appuser -G appgroup && \
    mkdir -p /var/lib/postgres-mcp-audit && \
    chown appuser:appgroup /var/lib/postgres-mcp-audit && \
    chmod 0700 /var/lib/postgres-mcp-audit

# Copy immutable production dependencies, skills, metadata, and built artifacts with final ownership
# so stage-1 avoids an expensive recursive chown/chmod copy-up over node_modules.
COPY --from=builder --chown=0:1001 /app/node_modules ./node_modules
COPY --chown=0:1001 skills/ ./skills/
COPY --chown=0:1001 package.json LICENSE ./
COPY --from=builder --chown=0:1001 /app/dist ./dist

# Keep /app and copied app assets read-only (root:appgroup, a-w)
RUN chown 0:1001 /app && \
    chmod a-w /app /app/package.json /app/LICENSE && \
    chmod -R a-w /app/dist /app/skills

# Set environment variables (default loopback bind; override with -e HOST=0.0.0.0 + --oauth-enabled or --auth-token)
ENV NODE_ENV=production
ENV HOST=127.0.0.1

# Switch to non-root user
USER appuser

# Expose HTTP port for Streamable HTTP transport (optional)
EXPOSE 3000

# Health check — transport-aware:
# HTTP:  fetch the /health endpoint via Node.js (curl intentionally excluded from production image)
# stdio: verify Node.js runtime is alive (no HTTP endpoint available)
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
    CMD if [ "$MCP_TRANSPORT" = "http" ]; then \
        node -e "fetch('http://localhost:' + (process.env.PORT || '3000') + '/health').then(r => r.ok ? process.exit(0) : process.exit(1)).catch(() => process.exit(1))" || exit 1; \
    else \
        node -e "console.log('healthy')" || exit 1; \
    fi

# Run the MCP server
ENTRYPOINT ["node", "dist/cli.js"]

# Labels for Docker Hub & OCI Registry
ARG GIT_SHA=unknown
LABEL maintainer="Adamic.tech"
LABEL description="PostgreSQL MCP server with 320 tools, isolated-vm V8 Code Mode, OAuth 2.1, Streamable HTTP, SystemDb audit, Prometheus/OTel, PgBouncer/Patroni/pgBackRest, and 12 extensions"
LABEL version="4.0.0"
LABEL org.opencontainers.image.title="postgres-mcp"
LABEL org.opencontainers.image.description="PostgreSQL MCP server with 320 tools, isolated-vm V8 Code Mode, OAuth 2.1, Streamable HTTP, SystemDb audit, Prometheus/OTel, PgBouncer/Patroni/pgBackRest, and 12 extensions"
LABEL org.opencontainers.image.version="4.0.0"
LABEL org.opencontainers.image.revision="${GIT_SHA}"
LABEL org.opencontainers.image.authors="Adamic.tech"
LABEL org.opencontainers.image.licenses="MIT"
LABEL org.opencontainers.image.source="https://github.com/neverinfamous/postgres-mcp"
LABEL io.modelcontextprotocol.server.name="io.github.neverinfamous/postgres-mcp"
