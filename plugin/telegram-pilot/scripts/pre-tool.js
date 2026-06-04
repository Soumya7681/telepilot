#!/usr/bin/env node
/**
 * PreToolUse hook - remote question + permission gate.
 *
 * Fires before every tool runs. We route Claude's request to the daemon (which
 * relays it to Telegram) and emit a decision so Claude proceeds or is blocked
 * without ever showing a local prompt.
 *
 * Two kinds of question are handled:
 *  - AskUserQuestion (multiple-choice) -> the daemon shows the question with one
 *    button per option (plus free-text). The chosen answer comes back and we
 *    `deny` the tool with that answer as the reason, so Claude never opens the
 *    local picker and instead proceeds using the answer.
 *  - every other tool -> a permission request (Approve / Deny buttons).
 *
 * Remote control is OFF by default. While off we emit nothing and exit, so the
 * plugin is invisible and Claude's normal local prompts apply - no daemon calls,
 * no noise. The gate only engages once you start control (autostart launcher or
 * /begin from Telegram).
 *
 * Fallbacks (so the gate never traps a session):
 *  - daemon unreachable / timeout -> emit `ask` (Claude's normal local prompt).
 *  - remote control released mid-flight -> daemon replies disengaged -> emit `ask`.
 */
const { post, readStdin, isEngagedFor } = require('./lib');

function emit(decision, reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,        // 'allow' | 'deny' | 'ask'
      permissionDecisionReason: reason || ''
    }
  }));
}

async function handleQuestion(payload) {
  let result;
  try {
    const input = payload.tool_input || {};
    result = await post('/question', { questions: input.questions, cwd: payload.cwd, session_id: payload.session_id }, 595000);
  } catch (e) {
    emit('ask', `telegram-pilot daemon unreachable: ${e.message}`);
    return;
  }
  if (result.disengaged) {
    emit('ask', result.reason || 'Remote control released.');
    return;
  }
  // Deny the tool call and feed the answer back so Claude uses it directly
  // instead of opening the local question picker.
  emit('deny',
    'Do not call AskUserQuestion. The user already answered via Telegram:\n' +
    `${result.answer}\n\nProceed using that answer.`);
}

async function handlePermission(payload) {
  let result;
  try {
    result = await post('/permission', {
      tool_name: payload.tool_name,
      tool_input: payload.tool_input,
      cwd: payload.cwd,
      session_id: payload.session_id
    }, 595000);
  } catch (e) {
    // Daemon down: defer to Claude's own permission flow rather than guess.
    emit('ask', `telegram-pilot daemon unreachable: ${e.message}`);
    return;
  }

  if (result.decision === 'allow') {
    emit('allow', result.reason || 'Approved via Telegram.');
  } else if (result.decision === 'ask') {
    emit('ask', result.reason || 'Remote control released.');
  } else {
    emit('deny', result.reason || 'Denied via Telegram.');
  }
}

(async () => {
  // Off by default, and only for the session remote control is bound to. Any
  // other Claude CLI session keeps its normal local prompts - no daemon calls.
  const payload = await readStdin();
  if (!isEngagedFor(payload.session_id)) process.exit(0);

  if (payload.tool_name === 'AskUserQuestion') {
    await handleQuestion(payload);
  } else {
    await handlePermission(payload);
  }
  process.exit(0);
})();
