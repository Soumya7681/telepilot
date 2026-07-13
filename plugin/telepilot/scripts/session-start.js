#!/usr/bin/env node
/**
 * SessionStart hook - tells the daemon a piloted session is live so it can
 * notify you on Telegram. Best-effort: never blocks or fails the session.
 */
const { post, readStdin } = require('./lib');

(async () => {
  const payload = await readStdin();
  // The piloted launcher sets PILOT_AUTOSTART=1 so this session begins under
  // remote control. Ordinary sessions leave it unset and stay off until you
  // send /begin from Telegram.
  payload.autostart = process.env.PILOT_AUTOSTART === '1';
  payload.cli = 'claude';
  try {
    await post('/session-start', payload, 5000);
  } catch (_) {
    // Daemon not running yet - that's fine, just continue.
  }
  process.exit(0);
})();
