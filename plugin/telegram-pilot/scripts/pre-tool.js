#!/usr/bin/env node
/**
 * PreToolUse hook - remote permission gate.
 *
 * Fires before every tool runs. We ask the daemon (which relays the request to
 * Telegram with Approve / Deny buttons) and emit the user's decision so Claude
 * proceeds or is blocked without ever showing a local prompt.
 *
 *  - allow -> Claude runs the tool.
 *  - deny  -> Claude is blocked and told why.
 *  - daemon unreachable / timeout -> fall back to Claude's normal prompt (ask),
 *    so a missing daemon never silently auto-approves.
 */
const { post, readStdin } = require('./lib');

function emit(decision, reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,        // 'allow' | 'deny' | 'ask'
      permissionDecisionReason: reason || ''
    }
  }));
}

(async () => {
  const payload = await readStdin();
  let result;
  try {
    result = await post('/permission', {
      tool_name: payload.tool_name,
      tool_input: payload.tool_input,
      cwd: payload.cwd
    }, 595000);
  } catch (e) {
    // Daemon down: defer to Claude's own permission flow rather than guess.
    emit('ask', `telegram-pilot daemon unreachable: ${e.message}`);
    process.exit(0);
  }

  if (result.decision === 'allow') {
    emit('allow', result.reason || 'Approved via Telegram.');
  } else {
    emit('deny', result.reason || 'Denied via Telegram.');
  }
  process.exit(0);
})();
