# Bridge daemon for claude-pilot.
# Runs the Telegram <-> Claude Code bridge that the plugin hooks POST to.
FROM node:24-alpine

WORKDIR /app

# Install dependencies first for better layer caching.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Copy the daemon source.
COPY daemon ./daemon

# The bridge listens here (override with PILOT_PORT). Documented for clarity;
# with host networking this is informational only.
EXPOSE 8787

CMD ["node", "daemon/index.js"]
