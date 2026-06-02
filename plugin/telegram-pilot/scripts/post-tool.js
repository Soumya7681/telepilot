#!/usr/bin/env node
/**
 * PostToolUse hook - optionally relays each tool the agent runs to Telegram
 * (the daemon only forwards these when PILOT_RELAY_TOOLS=true). Best-effort.
 */
const { post, readStdin, isEngaged } = require('./lib');

(async () => {
  // Off by default: nothing to relay.
  if (!isEngaged()) process.exit(0);

  const payload = await readStdin();
  try {
    await post('/tool', { tool_name: payload.tool_name }, 5000);
  } catch (_) {
    // ignore
  }
  process.exit(0);
})();
