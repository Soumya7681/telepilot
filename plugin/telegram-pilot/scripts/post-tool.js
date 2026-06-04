#!/usr/bin/env node
/**
 * PostToolUse hook - optionally relays each tool the agent runs to Telegram
 * (the daemon only forwards these when PILOT_RELAY_TOOLS=true). Best-effort.
 */
const { post, readStdin, isEngagedFor } = require('./lib');

(async () => {
  const payload = await readStdin();
  // Off by default, and only for the bound session: nothing to relay otherwise.
  if (!isEngagedFor(payload.session_id)) process.exit(0);

  try {
    await post('/tool', { tool_name: payload.tool_name, session_id: payload.session_id }, 5000);
  } catch (_) {
    // ignore
  }
  process.exit(0);
})();
