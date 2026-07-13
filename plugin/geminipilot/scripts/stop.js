#!/usr/bin/env node
const { post, readStdin, shouldContactDaemon } = require('./lib');

const HEARTBEAT =
  '[telepilot] No new instruction has arrived yet. Do NOT use any tools ' +
  'or take any action. Reply with exactly: (idle)';

function continueWith(instruction) {
  // Gemini AfterAgent continuation loop mechanism
  return JSON.stringify({
    decision: 'deny',
    reason: instruction
  });
}

(async () => {
  const payload = await readStdin();
  
  if (payload.stop_hook_active) {
    process.exit(0);
  }

  if (!shouldContactDaemon(payload.session_id)) process.exit(0);

  // Map Gemini's prompt_response to reply_text for the daemon
  payload.reply_text = payload.prompt_response;
  payload.cli = 'gemini';

  let result;
  try {
    result = await post('/turn-ended', payload, 595000);
  } catch (_) {
    process.exit(0);
  }

  if (result.action === 'continue') {
    process.stdout.write(continueWith(result.instruction));
  } else if (result.action === 'wait') {
    process.stdout.write(continueWith(HEARTBEAT));
  }
  
  process.exit(0);
})();
