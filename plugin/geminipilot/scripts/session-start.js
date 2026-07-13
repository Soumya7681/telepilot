#!/usr/bin/env node
const { post, readStdin } = require('./lib');

(async () => {
  const payload = await readStdin();
  payload.autostart = process.env.PILOT_AUTOSTART === '1';
  payload.cli = 'gemini';
  try {
    await post('/session-start', payload, 5000);
  } catch (_) {}
  process.exit(0);
})();
