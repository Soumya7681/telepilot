require('dotenv').config();

const os = require('os');
const path = require('path');

const token = process.env.TELEGRAM_BOT_TOKEN;
const allowedUserId = Number(process.env.ALLOWED_USER_ID);

if (!token || !Number.isInteger(allowedUserId)) {
  console.error('❌ ERROR: Set TELEGRAM_BOT_TOKEN and a numeric ALLOWED_USER_ID in the .env file.');
  process.exit(1);
}

// Port the local bridge listens on. The plugin hooks POST here. If you change
// it, also export PILOT_PORT in the shell that launches Claude so the hooks
// reach the right port.
const port = Number(process.env.PILOT_PORT) || 8787;

// Address the bridge binds to. Defaults to loopback so native runs stay local.
// In Docker set PILOT_BIND=0.0.0.0 so a published port can reach it; the host
// port is still mapped to 127.0.0.1 only, keeping the bridge off the network.
const bindHost = process.env.PILOT_BIND || '127.0.0.1';

// How long the daemon holds a /turn-ended request open while waiting for your
// next instruction, in ms. Must stay safely below the Stop hook's timeout
// (set to 600s in the plugin) so the daemon always answers first.
const pollMs = Number(process.env.PILOT_POLL_MS) || 570000;

// Relay every tool the agent runs to Telegram (noisy). Off by default.
const relayTools = (process.env.PILOT_RELAY_TOOLS || 'false').toLowerCase() === 'true';

// How long a /permission request parks waiting for you to tap Approve/Deny, in
// ms. Must stay below the PreToolUse hook timeout (600s) so the daemon answers
// first. On timeout the request is denied.
const permPollMs = Number(process.env.PILOT_PERM_POLL_MS) || 595000;

// Shared on/off state file. The daemon writes it; the plugin hooks read it to
// decide whether remote control is engaged. Must match the path the hooks
// compute (home dir, not tmpdir, which differs across sandboxed processes).
const stateFile = process.env.PILOT_STATE_FILE ||
  path.join(os.homedir(), '.claude', 'telegram-pilot-state.json');

// Full daemon snapshot (known sessions + engagement) so a restart can resume
// rather than forget every session it had learned about. Only the daemon reads
// and writes this; the hooks use the lighter stateFile above.
const sessionsFile = process.env.PILOT_SESSIONS_FILE ||
  path.join(os.homedir(), '.claude', 'telegram-pilot-sessions.json');

module.exports = { token, allowedUserId, port, bindHost, pollMs, relayTools, permPollMs, stateFile, sessionsFile };
