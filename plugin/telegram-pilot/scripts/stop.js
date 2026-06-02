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
 * If the daemon is unreachable we allow the stop so the session never hangs.
 */
const { post, readStdin } = require('./lib');

const HEARTBEAT =
  '[telegram-pilot] No new instruction has arrived yet. Do NOT use any tools ' +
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
  const payload = await readStdin();
  let result;
  try {
    result = await post('/turn-ended', payload, 595000);
  } catch (e) {
    // Daemon down: don't trap the session - allow it to stop.
    process.stdout.write(JSON.stringify({ systemMessage: `telegram-pilot: ${e.message}; stopping.` }));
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
