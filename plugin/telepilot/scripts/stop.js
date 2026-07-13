#!/usr/bin/env node
/**
 * Stop hook - the heart of the remote-control loop.
 *
 * Fires when Claude finishes a turn. We report the turn to the daemon (which
 * relays Claude's reply to Telegram) and then wait for your next instruction.
 *
 *  - instruction arrives -> emit a "block" decision so Claude does NOT stop and
 *    continues with your instruction as its next task.
 *  - idle timeout (wait) -> emit a cheap heartbeat instruction to keep the loop
 *    alive (the daemon suppresses the resulting "(idle)" ack).
 *  - /done (stop) -> emit nothing and exit 0, letting Claude stop normally.
 *
 * Remote control is OFF by default: while off we emit nothing and exit, so the
 * session stops normally and the loop never engages on its own.
 *
 * If the daemon is unreachable we allow the stop so the session never hangs.
 */
const { post, readStdin, shouldContactDaemon } = require('./lib');

const HEARTBEAT =
  '[telepilot] No new instruction has arrived yet. Do NOT use any tools ' +
  'or take any action. Reply with exactly: (idle)';

function continueWith(instruction) {
  // For the Stop hook, the only valid continuation shape is
  // `{ decision: "block", reason }` — `reason` is fed back to Claude as its
  // next task. Do NOT add hookSpecificOutput here: the Stop event has no
  // hookSpecificOutput variant, and including one fails schema validation.
  return JSON.stringify({
    decision: 'block',
    reason: instruction
  });
}

(async () => {
  // Off by default. We contact the daemon when this session is the bound one
  // (the normal loop) or when remote control is armed (so an already-running
  // session can be adopted at this turn boundary). Any other Claude CLI session
  // stays silent and stops normally - the loop never engages on it.
  const payload = await readStdin();
  payload.cli = 'claude';
  if (!shouldContactDaemon(payload.session_id)) process.exit(0);

  let result;
  try {
    result = await post('/turn-ended', payload, 595000);
  } catch (_) {
    // Daemon down: don't trap the session - allow it to stop, silently.
    process.exit(0);
  }

  if (result.action === 'continue') {
    process.stdout.write(continueWith(result.instruction));
  } else if (result.action === 'wait') {
    process.stdout.write(continueWith(HEARTBEAT));
  }
  // action === 'stop' (or anything else): emit nothing -> Claude stops.
  process.exit(0);
})();
