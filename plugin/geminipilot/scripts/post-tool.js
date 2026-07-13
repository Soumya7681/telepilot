#!/usr/bin/env node
const { post, readStdin, isVerboseFor } = require('./lib');

(async () => {
  const payload = await readStdin();
  
  if (isVerboseFor(payload.session_id)) {
    try {
      await post('/tool', {
        session_id: payload.session_id,
        tool_name: payload.tool_name,
        tool_input: payload.tool_input
      }, 5000);
    } catch (_) {}
  }
  process.exit(0);
})();
