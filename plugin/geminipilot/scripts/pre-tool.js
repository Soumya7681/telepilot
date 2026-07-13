#!/usr/bin/env node
const { post, readStdin, isEngagedFor } = require('./lib');

function emit(decision, reason) {
  process.stdout.write(JSON.stringify({
    decision: decision,
    reason: reason || ''
  }));
}

(async () => {
  const payload = await readStdin();
  if (!isEngagedFor(payload.session_id)) process.exit(0);

  // AskUserQuestion relay is out of scope for Gemini v1
  
  let result;
  try {
    result = await post('/permission', {
      tool_name: payload.tool_name,
      tool_input: payload.tool_input,
      cwd: payload.cwd,
      session_id: payload.session_id
    }, 595000);
  } catch (e) {
    // Daemon unreachable
    process.exit(0);
  }

  if (result.decision === 'allow') {
    emit('allow', result.reason || 'Approved via Telegram.');
  } else if (result.decision === 'ask') {
    // ask is unsupported by Gemini CLI, emit nothing to defer to Gemini's own approval flow
    process.exit(0);
  } else {
    emit('deny', result.reason || 'Denied via Telegram.');
  }
  process.exit(0);
})();
