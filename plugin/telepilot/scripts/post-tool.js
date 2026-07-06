#!/usr/bin/env node
/**
 * PostToolUse hook - optionally relays each tool the agent runs to Telegram
 * (the daemon only forwards these when PILOT_RELAY_TOOLS=true). Best-effort.
 */
const { post, readStdin, isVerboseFor } = require('./lib');

(async () => {
  const payload = await readStdin();
  // Only relay when the live feed (/verbose) is on for the bound session - so an
  // ordinary or quiet session never pays for a per-tool daemon call.
  if (!isVerboseFor(payload.session_id)) process.exit(0);

  try {
    await post('/tool', {
      tool_name: payload.tool_name,
      tool_input: payload.tool_input,
      session_id: payload.session_id
    }, 5000);
  } catch (_) {
    // ignore
  }
  process.exit(0);
})();
