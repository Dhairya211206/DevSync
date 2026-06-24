# ── Stage 1: Build dependencies ───────────────────────────────────
FROM node:20-alpine AS deps

WORKDIR /app

# Copy only package files first (better layer caching)
COPY package*.json ./
RUN npm ci --only=production

# ── Stage 2: Production image ──────────────────────────────────────
FROM node:20-alpine AS runner

WORKDIR /app

# Create a non-root user for security
RUN addgroup -S devsync && adduser -S devsync -G devsync

# Copy deps and source
COPY --from=deps /app/node_modules ./node_modules
COPY . .

# Make sure uploads/temp dir exists
RUN mkdir -p /tmp/devsync && chown -R devsync:devsync /tmp/devsync

# Switch to non-root user
USER devsync

EXPOSE 5000

ENV NODE_ENV=production
ENV PORT=5000

CMD ["node", "server.js"]
